package com.ideabox;

import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.provider.BaseColumns;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.media.MediaMuxer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Composes a narrated explainer MP4 on-device from the per-scene assets
 * IdeaBox already downloaded (scene-N.mp3 + scene-N.jpg/png):
 *   1. H.264 video pass (MediaCodec, byte-buffer input) — each illustration
 *      held for its narration's duration with a slow zoom (Ken Burns).
 *   2. Audio pass — each MP3 is decoded to PCM and re-encoded as one AAC
 *      track (MediaMuxer rejects MP3 tracks in MP4 on many devices), with
 *      cumulative scene timing baked into the sample timestamps.
 *   3. Merge pass (MediaMuxer) — copies the video and AAC tracks into one MP4.
 *   4. Exports a copy to Movies/IdeaBox via MediaStore.
 * Progress is exposed through the static fields for the Rust host to poll.
 */
public class VideoComposer {
    public static volatile int progressPercent = 0;
    public static volatile String progressLabel = "";

    // Frame size, set per compose() from the user's orientation choice
    // (1280x720 landscape / 720x1280 portrait).
    private static int WIDTH = 1280;
    private static int HEIGHT = 720;
    private static final int FPS = 24;
    private static final long FRAME_US = 1_000_000L / FPS;
    private static final int BIT_RATE = 2_500_000;

    private static final Pattern SCENE_AUDIO =
            Pattern.compile("scene-(\\d+)\\.mp3");

    private static class Scene {
        int index;
        File audio;
        File image;
        long durationUs;
        byte[] pcm;        // decoded 16-bit PCM, filled by decodeScenePcm
        int sampleRate;
        int channels;
    }

    private static class Src {
        MediaExtractor extractor;
        int muxTrack;
        long offsetUs;
        ByteBuffer buffer = ByteBuffer.allocate(4 * 1024 * 1024);
        boolean done = false;
        long nextPts = Long.MAX_VALUE;
    }

    /** JNI-friendly entry point: errors come back as "ERROR: …" strings
     *  instead of Java exceptions crossing the bridge. */
    public static String composeSafe(Context context, String mediaDirPath, String outputPath,
                                     String orientation) {
        try {
            return compose(context, mediaDirPath, outputPath, orientation);
        } catch (Throwable t) {
            return "ERROR: " + t.toString();
        }
    }

    /** Finds the newest exported copy in Movies/IdeaBox by display name. */
    private static Uri findVideoUri(Context context, String displayName) {
        Cursor cursor = null;
        try {
            cursor = context.getContentResolver().query(
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                    new String[]{BaseColumns._ID},
                    MediaStore.Video.Media.DISPLAY_NAME + "=?",
                    new String[]{displayName},
                    MediaStore.Video.Media.DATE_ADDED + " DESC");
            if (cursor != null && cursor.moveToFirst()) {
                long id = cursor.getLong(0);
                return ContentUris.withAppendedId(
                        MediaStore.Video.Media.EXTERNAL_CONTENT_URI, id);
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return null;
    }

    /** Opens the compiled video in an external app. Prefers the system
     *  Files app when it resolves for video/*, otherwise shows the system
     *  chooser so the user picks. Returns "OK" or "ERROR: …". */
    public static String openVideoSafe(Context context, String displayName) {
        try {
            Uri uri = findVideoUri(context, displayName);
            if (uri == null) return "ERROR: compiled video not found in Movies/IdeaBox";
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, "video/mp4");
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            // Try the system Files app first. Deliberately start rather
            // than resolveActivity: package-visibility rules (Android 11+)
            // hide other apps from queries without a <queries> manifest
            // entry, while starting still works when the handler exists.
            String[] filesPackages = {
                    "com.google.android.apps.nbu.files", // Files by Google (current)
                    "com.google.android.apps.nmonster",  // Files by Google (legacy)
                    "com.sec.android.app.myfiles",       // Samsung My Files
                    "com.android.documentsui",           // AOSP Files
            };
            boolean direct = false;
            for (String pkg : filesPackages) {
                try {
                    Intent targeted = new Intent(Intent.ACTION_VIEW);
                    targeted.setDataAndType(uri, "video/mp4");
                    targeted.setPackage(pkg);
                    targeted.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    context.startActivity(targeted);
                    direct = true;
                    break;
                } catch (Exception ignored) {
                    // try the next Files app / the chooser below
                }
            }
            if (!direct) {
                Intent chooser = Intent.createChooser(view, "Open with");
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                context.startActivity(chooser);
            }
            return "OK";
        } catch (Throwable t) {
            return "ERROR: " + t.toString();
        }
    }

    /** Shares the compiled video via the system share sheet.
     *  Returns "OK" or "ERROR: …". */
    public static String shareVideoSafe(Context context, String displayName) {
        try {
            Uri uri = findVideoUri(context, displayName);
            if (uri == null) return "ERROR: compiled video not found in Movies/IdeaBox";
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("video/mp4");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "Share video");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            context.startActivity(chooser);
            return "OK";
        } catch (Throwable t) {
            return "ERROR: " + t.toString();
        }
    }

    public static String compose(Context context, String mediaDirPath, String outputPath,
                                 String orientation) throws Exception {
        if ("portrait".equals(orientation)) {
            WIDTH = 720;
            HEIGHT = 1280;
        } else {
            WIDTH = 1280;
            HEIGHT = 720;
        }
        progressPercent = 0;
        progressLabel = "Preparing scenes…";
        File mediaDir = new File(mediaDirPath);
        List<Scene> scenes = discover(mediaDir);
        if (scenes.isEmpty()) {
            throw new Exception("no_scenes: create the narrated explainer first");
        }
        for (Scene s : scenes) {
            s.durationUs = probeDurationUs(s.audio);
        }

        File tempVideo = new File(mediaDir, "video-only.mp4");
        encodeVideo(scenes, tempVideo.getAbsolutePath());

        // MediaMuxer rejects MP3 tracks in MP4 on many devices, so the
        // narration is decoded to PCM and re-encoded as one AAC track with
        // scene timing baked into its timestamps.
        progressPercent = 70;
        progressLabel = "Encoding narration…";
        File tempAudio = new File(mediaDir, "audio-only.mp4");
        transcodeAudio(scenes, tempAudio.getAbsolutePath());

        progressPercent = 80;
        progressLabel = "Mixing narration…";
        File out = new File(outputPath);
        if (out.getParentFile() != null) out.getParentFile().mkdirs();
        long totalUs = 0;
        for (Scene s : scenes) totalUs += s.durationUs;
        muxFinal(tempVideo.getAbsolutePath(), tempAudio.getAbsolutePath(),
                out.getAbsolutePath(), totalUs);
        //noinspection ResultOfMethodCallIgnored
        tempVideo.delete();
        //noinspection ResultOfMethodCallIgnored
        tempAudio.delete();

        progressPercent = 95;
        progressLabel = "Saving to Movies…";
        String name = "ideabox-" + mediaDir.getName() + ".mp4";
        String saved = exportToMovies(context, out, name);
        progressPercent = 100;
        progressLabel = "Done";
        return saved != null ? saved : out.getAbsolutePath();
    }

    private static List<Scene> discover(File mediaDir) {
        List<Scene> scenes = new ArrayList<>();
        File[] files = mediaDir.listFiles();
        if (files == null) return scenes;
        for (File f : files) {
            Matcher m = SCENE_AUDIO.matcher(f.getName());
            if (!m.matches()) continue;
            Scene s = new Scene();
            s.index = Integer.parseInt(m.group(1));
            s.audio = f;
            File jpg = new File(mediaDir, "scene-" + s.index + ".jpg");
            File png = new File(mediaDir, "scene-" + s.index + ".png");
            s.image = jpg.exists() ? jpg : png;
            scenes.add(s);
        }
        Collections.sort(scenes, new Comparator<Scene>() {
            @Override public int compare(Scene a, Scene b) {
                return Integer.compare(a.index, b.index);
            }
        });
        return scenes;
    }

    private static long probeDurationUs(File audio) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(audio.getAbsolutePath());
            String value = retriever.extractMetadata(
                    MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (value != null) {
                long ms = Long.parseLong(value);
                if (ms > 0) return ms * 1000L;
            }
        } catch (Exception ignored) {
        } finally {
            try { retriever.release(); } catch (Exception ignored) {}
        }
        return 3_000_000L;
    }

    // --- Video pass ---------------------------------------------------------

    private static void encodeVideo(List<Scene> scenes, String tempPath) throws Exception {
        MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        int colorFormat = pickColorFormat(codec);
        MediaFormat format = MediaFormat.createVideoFormat(
                MediaFormat.MIMETYPE_VIDEO_AVC, WIDTH, HEIGHT);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, colorFormat);
        format.setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, FPS);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        codec.start();

        MediaMuxer muxer = new MediaMuxer(tempPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        int trackIndex = -1;
        boolean muxerStarted = false;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();

        long totalFrames = 0;
        for (Scene s : scenes) totalFrames += Math.max(1, s.durationUs / FRAME_US);
        long frameNumber = 0;

        try {
            for (int scenePos = 0; scenePos < scenes.size(); scenePos++) {
                Scene scene = scenes.get(scenePos);
                progressLabel = "Encoding scene " + (scenePos + 1) + " of " + scenes.size() + "…";
                Bitmap source = BitmapFactory.decodeFile(scene.image.getAbsolutePath());
                if (source == null) {
                    throw new Exception("cannot decode image " + scene.image.getName());
                }
                long frames = Math.max(1, scene.durationUs / FRAME_US);
                boolean zoomIn = (scenePos % 2 == 0);
                int[] pixels = new int[WIDTH * HEIGHT];
                try {
                    for (long f = 0; f < frames; f++) {
                        float t = frames <= 1 ? 0f : (float) f / (float) (frames - 1);
                        float zoom = zoomIn ? 1.0f + 0.12f * t : 1.12f - 0.12f * t;
                        Bitmap frame = renderFrame(source, zoom);
                        try {
                            frame.getPixels(pixels, 0, WIDTH, 0, 0, WIDTH, HEIGHT);
                        } finally {
                            if (frame != source) frame.recycle();
                        }

                        int inputIndex = codec.dequeueInputBuffer(10_000);
                        while (inputIndex < 0) {
                            trackIndex = drain(codec, muxer, info, trackIndex, muxerStarted);
                            if (trackIndex >= 0 && !muxerStarted) {
                                muxer.start();
                                muxerStarted = true;
                            }
                            inputIndex = codec.dequeueInputBuffer(10_000);
                        }
                        ByteBuffer input = codec.getInputBuffer(inputIndex);
                        fillYuv(input, pixels, colorFormat);
                        codec.queueInputBuffer(inputIndex, 0, input.position(),
                                frameNumber * FRAME_US, 0);
                        frameNumber++;

                        trackIndex = drain(codec, muxer, info, trackIndex, muxerStarted);
                        if (trackIndex >= 0 && !muxerStarted) {
                            muxer.start();
                            muxerStarted = true;
                        }
                        progressPercent = (int) (70.0 * frameNumber / Math.max(1, totalFrames));
                    }
                } finally {
                    source.recycle();
                }
            }

            int inputIndex = codec.dequeueInputBuffer(10_000);
            while (inputIndex < 0) {
                trackIndex = drain(codec, muxer, info, trackIndex, muxerStarted);
                if (trackIndex >= 0 && !muxerStarted) {
                    muxer.start();
                    muxerStarted = true;
                }
                inputIndex = codec.dequeueInputBuffer(10_000);
            }
            codec.queueInputBuffer(inputIndex, 0, 0, frameNumber * FRAME_US,
                    MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            boolean eos = false;
            while (!eos) {
                int outIndex = codec.dequeueOutputBuffer(info, 10_000);
                if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (trackIndex < 0) {
                        trackIndex = muxer.addTrack(codec.getOutputFormat());
                    }
                    if (!muxerStarted) {
                        muxer.start();
                        muxerStarted = true;
                    }
                } else if (outIndex >= 0) {
                    writeOutput(codec, muxer, info, outIndex, trackIndex, muxerStarted);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) eos = true;
                }
            }
        } finally {
            try { codec.stop(); } catch (Exception ignored) {}
            codec.release();
            try {
                if (muxerStarted) muxer.stop();
            } catch (Exception ignored) {}
            muxer.release();
        }
    }

    private static int drain(MediaCodec codec, MediaMuxer muxer, MediaCodec.BufferInfo info,
                             int trackIndex, boolean muxerStarted) {
        int outIndex = codec.dequeueOutputBuffer(info, 0);
        if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            if (trackIndex < 0) trackIndex = muxer.addTrack(codec.getOutputFormat());
        } else if (outIndex >= 0) {
            writeOutput(codec, muxer, info, outIndex, trackIndex, muxerStarted);
        }
        return trackIndex;
    }

    private static void writeOutput(MediaCodec codec, MediaMuxer muxer,
                                    MediaCodec.BufferInfo info, int outIndex,
                                    int trackIndex, boolean muxerStarted) {
        if (info.size > 0 && muxerStarted && trackIndex >= 0) {
            ByteBuffer out = codec.getOutputBuffer(outIndex);
            out.position(info.offset);
            out.limit(info.offset + info.size);
            muxer.writeSampleData(trackIndex, out, info);
        }
        codec.releaseOutputBuffer(outIndex, false);
    }

    private static int pickColorFormat(MediaCodec codec) {
        MediaCodecInfo.CodecCapabilities caps = codec.getCodecInfo()
                .getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC);
        int semiPlanar = -1;
        for (int f : caps.colorFormats) {
            if (f == MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Planar) return f;
            if (f == MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420SemiPlanar) {
                semiPlanar = f;
            }
        }
        return semiPlanar >= 0 ? semiPlanar
                : MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Planar;
    }

    /** Center cover-crop to 16:9 with the requested zoom, scaled to frame size. */
    private static Bitmap renderFrame(Bitmap source, float zoom) {
        int sw = source.getWidth();
        int sh = source.getHeight();
        float targetAspect = (float) WIDTH / (float) HEIGHT;
        int baseW = sw;
        int baseH = sh;
        if ((float) sw / (float) sh > targetAspect) {
            baseW = (int) (sh * targetAspect);
        } else {
            baseH = (int) (sw / targetAspect);
        }
        int cropW = Math.max(2, (int) (baseW / zoom));
        int cropH = Math.max(2, (int) (baseH / zoom));
        int x = (sw - cropW) / 2;
        int y = (sh - cropH) / 2;
        Bitmap cropped = Bitmap.createBitmap(source, x, y, cropW, cropH);
        Bitmap scaled = Bitmap.createScaledBitmap(cropped, WIDTH, HEIGHT, true);
        // createBitmap/createScaledBitmap may return their input unchanged
        // (full-frame region / already target size) — never recycle those.
        if (cropped != scaled && cropped != source) cropped.recycle();
        return scaled;
    }

    /** RGB (0xAARRGGBB pixels) -> YUV420 planar or NV12 into the codec buffer. */
    private static void fillYuv(ByteBuffer out, int[] px, int colorFormat) {
        out.clear();
        int ySize = WIDTH * HEIGHT;
        int uvW = WIDTH / 2;
        int uvH = HEIGHT / 2;
        boolean planar = colorFormat
                == MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Planar;
        byte[] yuv = new byte[ySize + (planar ? 2 : 1) * uvW * uvH];
        for (int y = 0; y < HEIGHT; y++) {
            for (int x = 0; x < WIDTH; x++) {
                int c = px[y * WIDTH + x];
                int r = (c >> 16) & 0xff;
                int g = (c >> 8) & 0xff;
                int b = c & 0xff;
                yuv[y * WIDTH + x] = (byte) clamp(
                        (int) (0.299 * r + 0.587 * g + 0.114 * b) * 219 / 255 + 16);
            }
        }
        int uBase = ySize;
        int vBase = planar ? ySize + uvW * uvH : -1;
        for (int by = 0; by < uvH; by++) {
            for (int bx = 0; bx < uvW; bx++) {
                float uSum = 0;
                float vSum = 0;
                for (int dy = 0; dy < 2; dy++) {
                    for (int dx = 0; dx < 2; dx++) {
                        int c = px[(by * 2 + dy) * WIDTH + bx * 2 + dx];
                        int r = (c >> 16) & 0xff;
                        int g = (c >> 8) & 0xff;
                        int b = c & 0xff;
                        uSum += -0.14713 * r - 0.28886 * g + 0.436 * b;
                        vSum += 0.615 * r - 0.51499 * g - 0.10001 * b;
                    }
                }
                int u = clamp((int) (uSum / 4 * 224 / 255) + 128);
                int v = clamp((int) (vSum / 4 * 224 / 255) + 128);
                int idx = by * uvW + bx;
                if (planar) {
                    yuv[uBase + idx] = (byte) u;
                    yuv[vBase + idx] = (byte) v;
                } else {
                    yuv[uBase + idx * 2] = (byte) u;
                    yuv[uBase + idx * 2 + 1] = (byte) v;
                }
            }
        }
        out.put(yuv);
    }

    private static int clamp(int v) {
        return v < 0 ? 0 : (v > 255 ? 255 : v);
    }

    // --- Merge pass -----------------------------------------------------------

    // --- Audio transcode: MP3 -> PCM -> one AAC track ------------------------

    private static void decodeScenePcm(Scene scene) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        extractor.setDataSource(scene.audio.getAbsolutePath());
        MediaFormat format = null;
        int track = -1;
        for (int i = 0; i < extractor.getTrackCount(); i++) {
            MediaFormat f = extractor.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) {
                format = f;
                track = i;
                break;
            }
        }
        if (format == null) throw new Exception("no audio track in " + scene.audio.getName());
        extractor.selectTrack(track);
        scene.sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
        scene.channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);

        MediaCodec decoder = MediaCodec.createDecoderByType(
                format.getString(MediaFormat.KEY_MIME));
        decoder.configure(format, null, null, 0);
        decoder.start();
        java.io.ByteArrayOutputStream pcm = new java.io.ByteArrayOutputStream();
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean inputDone = false;
        boolean outputDone = false;
        try {
            while (!outputDone) {
                if (!inputDone) {
                    int inIndex = decoder.dequeueInputBuffer(10_000);
                    if (inIndex >= 0) {
                        ByteBuffer inBuf = decoder.getInputBuffer(inIndex);
                        int size = extractor.readSampleData(inBuf, 0);
                        if (size < 0) {
                            decoder.queueInputBuffer(inIndex, 0, 0, 0,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            decoder.queueInputBuffer(inIndex, 0, size,
                                    extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int outIndex = decoder.dequeueOutputBuffer(info, 10_000);
                if (outIndex >= 0) {
                    ByteBuffer outBuf = decoder.getOutputBuffer(outIndex);
                    if (info.size > 0) {
                        byte[] bytes = new byte[info.size];
                        outBuf.position(info.offset);
                        outBuf.get(bytes);
                        pcm.write(bytes);
                    }
                    decoder.releaseOutputBuffer(outIndex, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputDone = true;
                    }
                }
            }
        } finally {
            try { decoder.stop(); } catch (Exception ignored) {}
            decoder.release();
            extractor.release();
        }
        scene.pcm = pcm.toByteArray();
        if (scene.pcm.length == 0) {
            throw new Exception("decoded no audio from " + scene.audio.getName());
        }
    }

    private static void transcodeAudio(List<Scene> scenes, String tempPath) throws Exception {
        for (Scene s : scenes) decodeScenePcm(s);
        Scene first = scenes.get(0);
        for (Scene s : scenes) {
            if (s.sampleRate != first.sampleRate || s.channels != first.channels) {
                throw new Exception("mixed audio formats across scenes");
            }
        }
        int sr = first.sampleRate;
        int ch = first.channels;

        MediaCodec encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        MediaFormat format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sr, ch);
        format.setInteger(MediaFormat.KEY_AAC_PROFILE,
                MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        format.setInteger(MediaFormat.KEY_BIT_RATE, 128_000);
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16 * 1024);
        encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        encoder.start();

        MediaMuxer muxer = new MediaMuxer(tempPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        int trackIndex = -1;
        boolean muxerStarted = false;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long framesFed = 0;
        int bytesPerFrame = 2 * ch;
        try {
            for (Scene scene : scenes) {
                int offset = 0;
                while (offset < scene.pcm.length) {
                    int inIndex = encoder.dequeueInputBuffer(10_000);
                    while (inIndex < 0) {
                        trackIndex = drain(encoder, muxer, info, trackIndex, muxerStarted);
                        if (trackIndex >= 0 && !muxerStarted) {
                            muxer.start();
                            muxerStarted = true;
                        }
                        inIndex = encoder.dequeueInputBuffer(10_000);
                    }
                    ByteBuffer inBuf = encoder.getInputBuffer(inIndex);
                    int chunk = Math.min(inBuf.remaining(), scene.pcm.length - offset);
                    // Keep chunk boundaries on whole frames.
                    chunk -= chunk % bytesPerFrame;
                    if (chunk <= 0) chunk = Math.min(bytesPerFrame, scene.pcm.length - offset);
                    inBuf.clear();
                    inBuf.put(scene.pcm, offset, chunk);
                    long pts = framesFed * 1_000_000L / sr;
                    encoder.queueInputBuffer(inIndex, 0, chunk, pts, 0);
                    framesFed += chunk / bytesPerFrame;
                    offset += chunk;

                    trackIndex = drain(encoder, muxer, info, trackIndex, muxerStarted);
                    if (trackIndex >= 0 && !muxerStarted) {
                        muxer.start();
                        muxerStarted = true;
                    }
                }
                progressPercent = 70 + (int) (10.0 * (framesFed * 1_000_000L / sr)
                        / Math.max(1, totalDurationUs(scenes)));
            }
            int inIndex = encoder.dequeueInputBuffer(10_000);
            while (inIndex < 0) {
                trackIndex = drain(encoder, muxer, info, trackIndex, muxerStarted);
                if (trackIndex >= 0 && !muxerStarted) {
                    muxer.start();
                    muxerStarted = true;
                }
                inIndex = encoder.dequeueInputBuffer(10_000);
            }
            encoder.queueInputBuffer(inIndex, 0, 0, framesFed * 1_000_000L / sr,
                    MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            boolean eos = false;
            while (!eos) {
                int outIndex = encoder.dequeueOutputBuffer(info, 10_000);
                if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (trackIndex < 0) trackIndex = muxer.addTrack(encoder.getOutputFormat());
                    if (!muxerStarted) {
                        muxer.start();
                        muxerStarted = true;
                    }
                } else if (outIndex >= 0) {
                    writeOutput(encoder, muxer, info, outIndex, trackIndex, muxerStarted);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) eos = true;
                }
            }
        } finally {
            try { encoder.stop(); } catch (Exception ignored) {}
            encoder.release();
            try {
                if (muxerStarted) muxer.stop();
            } catch (Exception ignored) {}
            muxer.release();
        }
    }

    private static long totalDurationUs(List<Scene> scenes) {
        long total = 0;
        for (Scene s : scenes) total += s.durationUs;
        return total;
    }

    private static void muxFinal(String videoPath, String audioPath, String outputPath,
                                 long totalUs)
            throws Exception {
        MediaMuxer muxer = new MediaMuxer(outputPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        List<Src> sources = new ArrayList<>();
        try {
            sources.add(openSource(videoPath, "video/", 0, muxer));
            sources.add(openSource(audioPath, "audio/", 0, muxer));
            muxer.start();
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (true) {
                Src best = null;
                for (Src src : sources) {
                    if (!src.done && (best == null || src.nextPts < best.nextPts)) best = src;
                }
                if (best == null) break;
                int size = best.extractor.readSampleData(best.buffer, 0);
                if (size < 0) {
                    best.done = true;
                    continue;
                }
                long pts = best.nextPts;
                info.set(0, size, pts, best.extractor.getSampleFlags());
                best.buffer.position(0);
                best.buffer.limit(size);
                muxer.writeSampleData(best.muxTrack, best.buffer, info);
                best.extractor.advance();
                long t = best.extractor.getSampleTime();
                best.nextPts = t < 0 ? Long.MAX_VALUE : t + best.offsetUs;
                if (totalUs > 0) {
                    progressPercent = 80 + (int) (20.0 * Math.min(pts, totalUs) / totalUs);
                }
            }
        } finally {
            for (Src src : sources) {
                try { src.extractor.release(); } catch (Exception ignored) {}
            }
            try { muxer.stop(); } catch (Exception ignored) {}
            muxer.release();
        }
    }

    private static Src openSource(String path, String mimePrefix, long offsetUs,
                                  MediaMuxer muxer) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        extractor.setDataSource(path);
        for (int i = 0; i < extractor.getTrackCount(); i++) {
            MediaFormat format = extractor.getTrackFormat(i);
            String mime = format.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith(mimePrefix)) {
                Src src = new Src();
                src.extractor = extractor;
                src.offsetUs = offsetUs;
                extractor.selectTrack(i);
                src.muxTrack = muxer.addTrack(format);
                long t = extractor.getSampleTime();
                src.nextPts = (t < 0 ? 0 : t) + offsetUs;
                return src;
            }
        }
        extractor.release();
        throw new Exception("no track with mime " + mimePrefix + " in " + path);
    }

    // --- Export ---------------------------------------------------------------

    private static String exportToMovies(Context context, File src, String displayName)
            throws Exception {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Video.Media.DISPLAY_NAME, displayName);
            values.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
            values.put(MediaStore.Video.Media.RELATIVE_PATH,
                    Environment.DIRECTORY_MOVIES + "/IdeaBox");
            values.put(MediaStore.Video.Media.IS_PENDING, 1);
            Uri uri = context.getContentResolver().insert(
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return null;
            try (OutputStream os = context.getContentResolver().openOutputStream(uri);
                 FileInputStream in = new FileInputStream(src)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
            }
            values.clear();
            values.put(MediaStore.Video.Media.IS_PENDING, 0);
            context.getContentResolver().update(uri, values, null, null);
            return "Movies/IdeaBox/" + displayName;
        }
        return null;
    }
}
