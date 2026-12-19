package com.ideabox;

import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.media.MediaMuxer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.BaseColumns;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Composes a narrated explainer MP4 on-device from the per-scene assets
 * IdeaBox downloaded (scene-N.mp3 plus scene-N-shot-M.jpg/png):
 *   1. H.264 video pass (MediaCodec) drawn with Canvas + float Matrix:
 *      eased zooms/pans per shot, hard cuts, 0.35 s dissolves inside a
 *      scene, word-timed captions, hook text at 0 s, an end card, and a
 *      shared grade (tone curve, vignette, grain).
 *   2. Audio pass: MP3s decoded to PCM, loudness-normalised toward
 *      -16 LUFS with a limiter, re-encoded as one AAC track (MediaMuxer
 *      rejects MP3 tracks in MP4 on many devices).
 *   3. Merge pass (MediaMuxer) of the video and AAC tracks.
 *   4. Exports the MP4 to Movies/IdeaBox and the caption pack
 *      (.srt + .txt) to Downloads/IdeaBox via MediaStore.
 * A word-timed .srt is written next to the output MP4.
 * Progress is exposed through static fields for the Rust host to poll.
 */
public class VideoComposer {
    public static volatile int progressPercent = 0;
    public static volatile String progressLabel = "";

    private static int WIDTH = 720;
    private static int HEIGHT = 1280;
    private static final int FPS = 24;
    private static final long FRAME_US = 1_000_000L / FPS;
    private static final int BIT_RATE = 4_500_000;
    private static final float DISSOLVE_SECONDS = 0.35f;
    private static final float TARGET_LUFS = -16f;

    private static final Pattern SCENE_AUDIO = Pattern.compile("scene-(\\d+)\\.mp3");
    private static final Pattern SHOT_IMAGE =
            Pattern.compile("scene-(\\d+)-shot-(\\d+)\\.(jpg|png)");

    private static class Shot {
        File image;
        String motion = "zoom-in";
        Bitmap source; // pre-upscaled cover bitmap (loaded per scene)
    }

    private static class Scene {
        int index;
        File audio;
        long durationUs;
        String narration = "";
        List<Shot> shots = new ArrayList<>();
        byte[] pcm;
        int sampleRate = 24000;
        int channels = 1;
    }

    private static class Word {
        String text;
        long startUs;
        long endUs;
    }

    private static class Cue {
        List<Word> words = new ArrayList<>();
        long startUs;
        long endUs;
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
                                     String orientation, String title, String hook) {
        try {
            return compose(context, mediaDirPath, outputPath, orientation, title, hook);
        } catch (Throwable t) {
            return "ERROR: " + t.toString();
        }
    }

    public static String compose(Context context, String mediaDirPath, String outputPath,
                                 String orientation, String title, String hook)
            throws Exception {
        if ("landscape".equals(orientation)) {
            WIDTH = 1280;
            HEIGHT = 720;
        } else {
            WIDTH = 720;
            HEIGHT = 1280;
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
        readSceneMetadata(mediaDir, scenes);

        File out = new File(outputPath);
        if (out.getParentFile() != null) out.getParentFile().mkdirs();
        File tempVideo = new File(mediaDir, "video-only.mp4");
        File srt = new File(out.getPath().replaceAll("\\.mp4$", ".srt"));
        encodeVideo(scenes, title == null ? "" : title, hook == null ? "" : hook,
                tempVideo.getAbsolutePath(), srt);

        // MediaMuxer rejects MP3 tracks in MP4 on many devices, so the
        // narration is decoded to PCM and re-encoded as one AAC track.
        progressPercent = 60;
        progressLabel = "Encoding narration…";
        File tempAudio = new File(mediaDir, "audio-only.mp4");
        transcodeAudio(scenes, tempAudio.getAbsolutePath());

        progressPercent = 72;
        progressLabel = "Mixing video and narration…";
        long totalUs = 0;
        for (Scene s : scenes) totalUs += s.durationUs;
        muxFinal(tempVideo.getAbsolutePath(), tempAudio.getAbsolutePath(),
                out.getAbsolutePath(), totalUs);
        //noinspection ResultOfMethodCallIgnored
        tempVideo.delete();
        //noinspection ResultOfMethodCallIgnored
        tempAudio.delete();

        progressPercent = 92;
        progressLabel = "Saving to Movies…";
        String baseName = "ideabox-" + mediaDir.getName() + ".mp4";
        String saved = exportToMovies(context, out, baseName);
        if (srt.exists()) {
            exportToDownloads(context, srt, baseName.replaceAll("\\.mp4$", ".srt"), "text/plain");
        }
        File pack = new File(mediaDir, "ideapack.txt");
        if (pack.exists()) {
            exportToDownloads(context, pack, baseName.replaceAll("\\.mp4$", ".txt"), "text/plain");
        }
        progressPercent = 100;
        progressLabel = "Done";
        return saved != null ? saved : out.getAbsolutePath();
    }

    // --- Discovery ------------------------------------------------------------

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
            scenes.add(s);
        }
        Collections.sort(scenes, (a, b) -> Integer.compare(a.index, b.index));
        for (Scene s : scenes) {
            List<int[]> order = new ArrayList<>();
            for (File f : files) {
                Matcher m = SHOT_IMAGE.matcher(f.getName());
                if (m.matches() && Integer.parseInt(m.group(1)) == s.index) {
                    order.add(new int[]{Integer.parseInt(m.group(2))});
                }
            }
            Collections.sort(order, Comparator.comparingInt(a -> a[0]));
            for (int[] idx : order) {
                File jpg = new File(mediaDir, "scene-" + s.index + "-shot-" + idx[0] + ".jpg");
                File png = new File(mediaDir, "scene-" + s.index + "-shot-" + idx[0] + ".png");
                Shot shot = new Shot();
                shot.image = jpg.exists() ? jpg : png;
                s.shots.add(shot);
            }
            if (s.shots.isEmpty()) {
                // Plans made before the shot pipeline have one image/scene.
                File jpg = new File(mediaDir, "scene-" + s.index + ".jpg");
                File png = new File(mediaDir, "scene-" + s.index + ".png");
                if (jpg.exists() || png.exists()) {
                    Shot shot = new Shot();
                    shot.image = jpg.exists() ? jpg : png;
                    s.shots.add(shot);
                }
            }
            // Alternate fallback motion so consecutive shots differ.
            for (int i = 0; i < s.shots.size(); i++) {
                if (i % 2 == 1) s.shots.get(i).motion = "zoom-out";
            }
        }
        scenes.removeIf(s -> s.shots.isEmpty());
        return scenes;
    }

    /** scenes.json (written by the app) carries narration and shot motion. */
    private static void readSceneMetadata(File mediaDir, List<Scene> scenes) {
        File meta = new File(mediaDir, "scenes.json");
        if (!meta.exists()) return;
        try {
            String text = new String(readAll(meta), StandardCharsets.UTF_8);
            JSONArray arr = new JSONArray(text);
            for (int i = 0; i < arr.length() && i < scenes.size(); i++) {
                JSONObject o = arr.getJSONObject(i);
                Scene s = scenes.get(i);
                s.narration = o.optString("narration", "");
                JSONArray shots = o.optJSONArray("shots");
                if (shots == null) continue;
                for (int j = 0; j < shots.length() && j < s.shots.size(); j++) {
                    String motion = shots.getJSONObject(j).optString("motion", "");
                    if (motion.equals("zoom-in") || motion.equals("zoom-out")
                            || motion.equals("pan-left") || motion.equals("pan-right")) {
                        s.shots.get(j).motion = motion;
                    }
                }
            }
        } catch (Exception ignored) {
            // Metadata is an enhancement; the video still composes without it.
        }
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

    private static byte[] readAll(File file) throws Exception {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    // --- Video pass -----------------------------------------------------------

    private static float eased(float t) {
        // smoothstep: zero slope at both ends, no judder at shot boundaries
        return t * t * (3f - 2f * t);
    }

    private static Bitmap loadUpscaled(File file) {
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap src = BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
        if (src == null) return null;
        // Pre-upscale once so every animated frame is a downscale: cover
        // the frame with headroom for the max zoom/pan, using filtering.
        float cover = Math.max((float) WIDTH / src.getWidth(),
                (float) HEIGHT / src.getHeight());
        int targetW = Math.max(WIDTH, Math.round(src.getWidth() * cover * 1.15f));
        int targetH = Math.max(HEIGHT, Math.round(src.getHeight() * cover * 1.15f));
        Bitmap scaled = Bitmap.createScaledBitmap(src, targetW, targetH, true);
        if (scaled != src) src.recycle();
        return scaled;
    }

    /** Window of the (pre-upscaled) source drawn for this shot time. */
    private static void drawShot(Canvas canvas, Bitmap source, String motion,
                                 float t, Paint paint, int alpha) {
        float e = eased(Math.min(1f, Math.max(0f, t)));
        float zoom;
        float panX = 0f;
        float panY = 0f;
        if (motion.equals("zoom-out")) {
            zoom = 1.08f - 0.08f * e;
        } else if (motion.equals("pan-left") || motion.equals("pan-right")) {
            zoom = 1.10f;
        } else {
            zoom = 1.0f + 0.08f * e;
        }
        float w = source.getWidth() / zoom;
        float h = source.getHeight() / zoom;
        float maxX = source.getWidth() - w;
        float maxY = source.getHeight() - h;
        if (motion.equals("pan-left")) {
            panX = maxX * (1f - e);
        } else if (motion.equals("pan-right")) {
            panX = maxX * e;
        } else {
            panX = maxX / 2f;
        }
        panY = maxY / 2f;
        RectF srcRect = new RectF(panX, panY, panX + w, panY + h);
        RectF dstRect = new RectF(0, 0, WIDTH, HEIGHT);
        Matrix matrix = new Matrix();
        matrix.setRectToRect(srcRect, dstRect, Matrix.ScaleToFit.FILL);
        paint.setAlpha(alpha);
        canvas.drawBitmap(source, matrix, paint);
    }

    private static List<Cue> buildCues(String narration, long durationUs) {
        List<Cue> cues = new ArrayList<>();
        if (narration == null || narration.trim().isEmpty()) return cues;
        String[] raw = narration.trim().split("\\s+");
        List<String> words = new ArrayList<>();
        for (String w : raw) {
            if (!w.isEmpty()) words.add(w);
        }
        if (words.isEmpty()) return cues;
        int totalChars = 0;
        for (String w : words) totalChars += w.length() + 1;
        // Leave a small tail so the last word ends just before the cut.
        long usable = (long) (durationUs * 0.97);
        List<Word> timed = new ArrayList<>();
        long cursor = 0;
        for (String w : words) {
            long len = Math.max(1, usable * (w.length() + 1) / Math.max(1, totalChars));
            Word word = new Word();
            word.text = w;
            word.startUs = cursor;
            word.endUs = Math.min(usable, cursor + len);
            cursor = word.endUs;
            timed.add(word);
        }
        // Group into cues of at most 4 words / ~26 characters.
        Cue cue = new Cue();
        int chars = 0;
        for (Word word : timed) {
            if (cue.words.isEmpty()) cue.startUs = word.startUs;
            if (!cue.words.isEmpty()
                    && (cue.words.size() >= 4 || chars + word.text.length() > 26)) {
                cue.endUs = word.startUs;
                cues.add(cue);
                cue = new Cue();
                cue.startUs = word.startUs;
                chars = 0;
            }
            cue.words.add(word);
            chars += word.text.length() + 1;
            cue.endUs = word.endUs;
        }
        if (!cue.words.isEmpty()) {
            cue.endUs = Math.max(cue.endUs, cue.startUs + 1);
            cues.add(cue);
        }
        return cues;
    }

    private static void formatSrtTime(long us, StringBuilder sb) {
        long total = us / 1000; // ms
        long h = total / 3_600_000;
        long m = (total % 3_600_000) / 60_000;
        long s = (total % 60_000) / 1000;
        long ms = total % 1000;
        sb.append(String.format(Locale.US, "%02d:%02d:%02d,%03d", h, m, s, ms));
    }

    private static void encodeVideo(List<Scene> scenes, String title, String hook,
                                    String tempPath, File srtFile) throws Exception {
        MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        int colorFormat = pickColorFormat(codec);
        MediaFormat format = MediaFormat.createVideoFormat(
                MediaFormat.MIMETYPE_VIDEO_AVC, WIDTH, HEIGHT);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, colorFormat);
        format.setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE);
        format.setInteger(MediaFormat.KEY_BITRATE_MODE,
                MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, FPS);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        codec.start();

        MediaMuxer muxer = new MediaMuxer(tempPath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        int trackIndex = -1;
        boolean muxerStarted = false;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();

        long totalUs = 0;
        for (Scene s : scenes) totalUs += s.durationUs;
        long totalFrames = Math.max(1, totalUs / FRAME_US);

        Bitmap frameBitmap = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(frameBitmap);
        int[] pixels = new int[WIDTH * HEIGHT];

        Paint shotPaint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);
        ColorMatrix saturation = new ColorMatrix();
        saturation.setSaturation(1.08f);
        ColorMatrix contrast = new ColorMatrix(new float[]{
                1.06f, 0, 0, 0, -6f,
                0, 1.06f, 0, 0, -6f,
                0, 0, 1.06f, 0, -6f,
                0, 0, 0, 1, 0});
        saturation.postConcat(contrast);
        shotPaint.setColorFilter(new ColorMatrixColorFilter(saturation));

        Paint captionPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        captionPaint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        captionPaint.setTextSize(WIDTH * 0.045f);
        captionPaint.setTextAlign(Paint.Align.LEFT);
        captionPaint.setColor(Color.WHITE);
        Paint outlinePaint = new Paint(captionPaint);
        outlinePaint.setStyle(Paint.Style.STROKE);
        outlinePaint.setStrokeWidth(Math.max(4f, WIDTH * 0.008f));
        outlinePaint.setColor(Color.parseColor("#CC000000"));
        Paint activePaint = new Paint(captionPaint);
        activePaint.setColor(Color.parseColor("#B7D3E8"));

        Paint hookPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        hookPaint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        hookPaint.setTextSize(WIDTH * 0.058f);
        hookPaint.setColor(Color.WHITE);
        Paint hookOutline = new Paint(hookPaint);
        hookOutline.setStyle(Paint.Style.STROKE);
        hookOutline.setStrokeWidth(Math.max(5f, WIDTH * 0.010f));
        hookOutline.setColor(Color.parseColor("#CC000000"));

        Paint endPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        endPaint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        endPaint.setTextSize(WIDTH * 0.055f);
        endPaint.setColor(Color.WHITE);
        endPaint.setTextAlign(Paint.Align.CENTER);
        Paint ctaPaint = new Paint(endPaint);
        ctaPaint.setTextSize(WIDTH * 0.034f);
        ctaPaint.setColor(Color.parseColor("#B7D3E8"));

        Paint vignettePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        vignettePaint.setShader(new RadialGradient(WIDTH / 2f, HEIGHT / 2f,
                Math.max(WIDTH, HEIGHT) * 0.72f,
                new int[]{Color.TRANSPARENT, Color.TRANSPARENT, 0x77000000},
                new float[]{0f, 0.55f, 1f}, Shader.TileMode.CLAMP));

        Bitmap grain = makeGrain();
        Paint grainPaint = new Paint();
        grainPaint.setShader(new android.graphics.BitmapShader(
                grain, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT));
        grainPaint.setAlpha(16);

        List<String[]> srtEntries = new ArrayList<>();
        long frameNumber = 0;
        long sceneStartUs = 0;
        try {
            for (int scenePos = 0; scenePos < scenes.size(); scenePos++) {
                Scene scene = scenes.get(scenePos);
                progressLabel = "Painting scene " + (scenePos + 1) + " of " + scenes.size() + "…";
                for (Shot shot : scene.shots) {
                    shot.source = loadUpscaled(shot.image);
                    if (shot.source == null) {
                        throw new Exception("unreadable shot image in scene "
                                + scene.index + ": " + shot.image.getName());
                    }
                }
                int shotCount = Math.max(1, scene.shots.size());
                long shotUs = scene.durationUs / shotCount;
                List<Cue> cues = buildCues(scene.narration, scene.durationUs);

                long framesInScene = Math.max(1, scene.durationUs / FRAME_US);
                for (long f = 0; f < framesInScene; f++) {
                    long sceneTimeUs = f * FRAME_US;
                    int shotIdx = (int) Math.min(shotCount - 1, sceneTimeUs / Math.max(1, shotUs));
                    float withinShot = (sceneTimeUs - shotIdx * shotUs) / (float) Math.max(1, shotUs);
                    Shot shot = scene.shots.get(shotIdx);

                    canvas.drawColor(Color.BLACK);
                    drawShot(canvas, shot.source, shot.motion, withinShot, shotPaint, 255);

                    // Dissolve into the next shot at the end of this one.
                    float dissolveStart = 1f - DISSOLVE_SECONDS / (shotUs / 1_000_000f);
                    if (shotIdx + 1 < shotCount && withinShot > dissolveStart) {
                        float k = (withinShot - dissolveStart) / Math.max(0.0001f, 1f - dissolveStart);
                        drawShot(canvas, scene.shots.get(shotIdx + 1).source,
                                scene.shots.get(shotIdx + 1).motion, 0f, shotPaint,
                                (int) (255 * Math.min(1f, k)));
                    }

                    // Shared grade: vignette + grain over the plates.
                    canvas.drawRect(0, 0, WIDTH, HEIGHT, vignettePaint);
                    Matrix grainShift = new Matrix();
                    grainShift.setTranslate((frameNumber * 37) % 128, (frameNumber * 53) % 128);
                    grainPaint.getShader().setLocalMatrix(grainShift);
                    canvas.drawRect(0, 0, WIDTH, HEIGHT, grainPaint);

                    drawCaption(canvas, cues, sceneTimeUs, captionPaint, outlinePaint, activePaint);
                    if (scenePos == 0) {
                        drawHook(canvas, hook, sceneTimeUs, hookPaint, hookOutline);
                    }
                    boolean lastScene = scenePos == scenes.size() - 1;
                    if (lastScene) {
                        long endStart = scene.durationUs - 1_600_000L;
                        if (sceneTimeUs > endStart - 400_000L) {
                            drawEndCard(canvas, title, sceneTimeUs, endStart, endPaint, ctaPaint);
                        }
                    }

                    frameBitmap.getPixels(pixels, 0, WIDTH, 0, 0, WIDTH, HEIGHT);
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
                    progressPercent = (int) (60.0 * frameNumber / totalFrames);
                }

                // Caption cues for the .srt (global time).
                for (Cue cue : cues) {
                    StringBuilder sb = new StringBuilder();
                    formatSrtTime(sceneStartUs + cue.startUs, sb);
                    sb.append(" --> ");
                    formatSrtTime(sceneStartUs + cue.endUs, sb);
                    List<String> words = new ArrayList<>();
                    for (Word w : cue.words) words.add(w.text);
                    srtEntries.add(new String[]{sb.toString(), String.join(" ", words)});
                }
                sceneStartUs += scene.durationUs;

                for (Shot shot : scene.shots) {
                    if (shot.source != null && !shot.source.isRecycled()) shot.source.recycle();
                    shot.source = null;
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
                    if (trackIndex < 0) trackIndex = muxer.addTrack(codec.getOutputFormat());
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
            frameBitmap.recycle();
            grain.recycle();
            try { codec.stop(); } catch (Exception ignored) {}
            codec.release();
            try {
                if (muxerStarted) muxer.stop();
            } catch (Exception ignored) {}
            muxer.release();
        }

        StringBuilder srt = new StringBuilder();
        for (int i = 0; i < srtEntries.size(); i++) {
            srt.append(i + 1).append('\n')
                    .append(srtEntries.get(i)[0]).append('\n')
                    .append(srtEntries.get(i)[1]).append("\n\n");
        }
        try (FileOutputStream fos = new FileOutputStream(srtFile)) {
            fos.write(srt.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void drawCaption(Canvas canvas, List<Cue> cues, long timeUs,
                                    Paint base, Paint outline, Paint active) {
        Cue cue = null;
        for (Cue c : cues) {
            if (timeUs >= c.startUs && timeUs < c.endUs) {
                cue = c;
                break;
            }
        }
        if (cue == null) return;
        float maxWidth = WIDTH - 2 * 48;
        List<String> lines = new ArrayList<>();
        StringBuilder line = new StringBuilder();
        for (Word w : cue.words) {
            String candidate = line.length() == 0 ? w.text : line + " " + w.text;
            if (base.measureText(candidate) > maxWidth && line.length() > 0) {
                lines.add(line.toString());
                line = new StringBuilder(w.text);
            } else {
                line = new StringBuilder(candidate);
            }
        }
        if (line.length() > 0) lines.add(line.toString());

        float lineHeight = base.getTextSize() * 1.3f;
        float y = HEIGHT * 0.70f;
        for (String text : lines) {
            String[] words = text.split(" ");
            float totalWidth = 0;
            for (String w : words) totalWidth += base.measureText(w + " ");
            float x = (WIDTH - totalWidth) / 2f;
            for (String w : words) {
                boolean isActive = false;
                for (Word word : cue.words) {
                    if (word.text.equals(w) && timeUs >= word.startUs && timeUs < word.endUs) {
                        isActive = true;
                        break;
                    }
                }
                canvas.drawText(w, x, y, outline);
                canvas.drawText(w, x, y, isActive ? active : base);
                x += base.measureText(w + " ");
            }
            y += lineHeight;
        }
    }

    private static void drawHook(Canvas canvas, String hook, long timeUs,
                                 Paint paint, Paint outline) {
        if (hook == null || hook.trim().isEmpty()) return;
        long visibleUs = 2_500_000L;
        if (timeUs >= visibleUs) return;
        float alpha = 1f;
        if (timeUs < 200_000L) alpha = timeUs / 200_000f;
        if (timeUs > visibleUs - 400_000L) alpha = (visibleUs - timeUs) / 400_000f;
        paint.setAlpha((int) (255 * Math.max(0f, Math.min(1f, alpha))));
        outline.setAlpha((int) (204 * Math.max(0f, Math.min(1f, alpha))));
        List<String> lines = wrapText(hook.trim(), paint, WIDTH - 2 * 48, 3);
        float y = HEIGHT * 0.18f;
        for (String line : lines) {
            canvas.drawText(line, (WIDTH - paint.measureText(line)) / 2f, y, outline);
            canvas.drawText(line, (WIDTH - paint.measureText(line)) / 2f, y, paint);
            y += paint.getTextSize() * 1.25f;
        }
    }

    private static void drawEndCard(Canvas canvas, String title, long timeUs,
                                    long endStartUs, Paint titlePaint, Paint ctaPaint) {
        float alpha = Math.min(1f, (timeUs - (endStartUs - 400_000L)) / 400_000f);
        int a = (int) (255 * Math.max(0f, Math.min(1f, alpha)));
        Paint cover = new Paint();
        cover.setColor(Color.parseColor("#14121C"));
        cover.setAlpha((int) (a * 0.94f));
        canvas.drawRect(0, 0, WIDTH, HEIGHT, cover);
        titlePaint.setAlpha(a);
        ctaPaint.setAlpha(a);
        List<String> lines = wrapText(title == null ? "" : title.trim(), titlePaint,
                WIDTH - 2 * 64, 4);
        float lineHeight = titlePaint.getTextSize() * 1.25f;
        float y = HEIGHT / 2f - (lines.size() - 1) * lineHeight / 2f - lineHeight * 0.5f;
        for (String line : lines) {
            canvas.drawText(line, WIDTH / 2f, y, titlePaint);
            y += lineHeight;
        }
        canvas.drawText("Follow for the full story", WIDTH / 2f, y + 28f, ctaPaint);
    }

    private static List<String> wrapText(String text, Paint paint, float maxWidth, int maxLines) {
        List<String> lines = new ArrayList<>();
        if (text.isEmpty()) return lines;
        StringBuilder line = new StringBuilder();
        for (String word : text.split("\\s+")) {
            String candidate = line.length() == 0 ? word : line + " " + word;
            if (paint.measureText(candidate) > maxWidth && line.length() > 0) {
                lines.add(line.toString());
                if (lines.size() == maxLines) return lines;
                line = new StringBuilder(word);
            } else {
                line = new StringBuilder(candidate);
            }
        }
        if (line.length() > 0 && lines.size() < maxLines) lines.add(line.toString());
        return lines;
    }

    private static Bitmap makeGrain() {
        int size = 128;
        Bitmap grain = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        int[] px = new int[size * size];
        java.util.Random random = new java.util.Random(7);
        for (int i = 0; i < px.length; i++) {
            int v = random.nextInt(255);
            px[i] = Color.argb(255, v, v, v);
        }
        grain.setPixels(px, 0, size, 0, 0, size, size);
        return grain;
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
            int row = y * WIDTH;
            for (int x = 0; x < WIDTH; x++) {
                int c = px[row + x];
                int r = (c >> 16) & 0xff;
                int g = (c >> 8) & 0xff;
                int b = c & 0xff;
                yuv[row + x] = (byte) clamp(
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

    // --- Audio pass -----------------------------------------------------------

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
        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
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

        // Loudness: approximate integrated loudness from mean square and
        // normalise toward -16 LUFS with a hard limiter at full scale.
        double sumSq = 0;
        long count = 0;
        for (Scene s : scenes) {
            for (int i = 0; i + 1 < s.pcm.length; i += 2) {
                short v = (short) ((s.pcm[i] & 0xff) | (s.pcm[i + 1] << 8));
                sumSq += (double) v * v;
                count++;
            }
        }
        // Normalize int16 samples to [-1, 1] before the loudness estimate
        // (otherwise mean square is ~+90 dB off and the gain clamps).
        double meanSq = count > 0 ? sumSq / count / (32768.0 * 32768.0) : 0;
        double measuredLufs = meanSq > 0 ? -0.691 + 10 * Math.log10(meanSq) : TARGET_LUFS;
        double gain = Math.pow(10, (TARGET_LUFS - measuredLufs) / 20.0);
        gain = Math.max(0.25, Math.min(8.0, gain));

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
                byte[] normalized = new byte[scene.pcm.length];
                for (int i = 0; i + 1 < scene.pcm.length; i += 2) {
                    short v = (short) ((scene.pcm[i] & 0xff) | (scene.pcm[i + 1] << 8));
                    int out = (int) Math.round(v * gain);
                    out = Math.max(-32767, Math.min(32767, out));
                    normalized[i] = (byte) (out & 0xff);
                    normalized[i + 1] = (byte) ((out >> 8) & 0xff);
                }
                int offset = 0;
                while (offset < normalized.length) {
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
                    int chunk = Math.min(inBuf.remaining(), normalized.length - offset);
                    chunk -= chunk % bytesPerFrame;
                    if (chunk <= 0) chunk = Math.min(bytesPerFrame, normalized.length - offset);
                    inBuf.clear();
                    inBuf.put(normalized, offset, chunk);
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

    // --- Merge pass -----------------------------------------------------------

    private static void muxFinal(String videoPath, String audioPath, String outputPath,
                                 long totalUs) throws Exception {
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
                    progressPercent = 72 + (int) (20.0 * Math.min(pts, totalUs) / totalUs);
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
                copy(in, os);
            }
            values.clear();
            values.put(MediaStore.Video.Media.IS_PENDING, 0);
            context.getContentResolver().update(uri, values, null, null);
            return "Movies/IdeaBox/" + displayName;
        }
        return null;
    }

    private static void exportToDownloads(Context context, File src, String displayName,
                                          String mime) throws Exception {
        if (Build.VERSION.SDK_INT < 29) return;
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, displayName);
        values.put(MediaStore.Downloads.MIME_TYPE, mime);
        values.put(MediaStore.Downloads.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS + "/IdeaBox");
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri uri = context.getContentResolver().insert(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) return;
        try (OutputStream os = context.getContentResolver().openOutputStream(uri);
             FileInputStream in = new FileInputStream(src)) {
            copy(in, os);
        }
        values.clear();
        values.put(MediaStore.Downloads.IS_PENDING, 0);
        context.getContentResolver().update(uri, values, null, null);
    }

    private static void copy(FileInputStream in, OutputStream os) throws Exception {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
    }

    /** Finds the newest exported video in Movies/IdeaBox by display name. */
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

    private static Uri findDownloadUri(Context context, String displayName) {
        Cursor cursor = null;
        try {
            cursor = context.getContentResolver().query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[]{BaseColumns._ID},
                    MediaStore.Downloads.DISPLAY_NAME + "=?",
                    new String[]{displayName},
                    MediaStore.Downloads.DATE_ADDED + " DESC");
            if (cursor != null && cursor.moveToFirst()) {
                long id = cursor.getLong(0);
                return ContentUris.withAppendedId(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, id);
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return null;
    }

    /** Opens the exported video in an external app. Prefers the system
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

    /** Shares the upload pack (MP4 + .srt + .txt) via the system sheet.
     *  Returns "OK" or "ERROR: …". */
    public static String sharePackSafe(Context context, String displayName) {
        try {
            Uri video = findVideoUri(context, displayName);
            if (video == null) return "ERROR: compiled video not found in Movies/IdeaBox";
            String base = displayName.replaceAll("\\.mp4$", "");
            List<Uri> uris = new ArrayList<>();
            List<String> types = new ArrayList<>();
            uris.add(video);
            types.add("video/mp4");
            Uri srt = findDownloadUri(context, base + ".srt");
            if (srt != null) {
                uris.add(srt);
                types.add("text/plain");
            }
            Uri txt = findDownloadUri(context, base + ".txt");
            if (txt != null) {
                uris.add(txt);
                types.add("text/plain");
            }
            Intent send = new Intent();
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (uris.size() > 1) {
                send.setAction(Intent.ACTION_SEND_MULTIPLE);
                send.putParcelableArrayListExtra(Intent.EXTRA_STREAM,
                        new ArrayList<>(uris));
                boolean onlyText = types.subList(1, types.size()).stream()
                        .allMatch(t -> t.startsWith("text/"));
                send.setType(onlyText ? "*/*" : "video/mp4");
            } else {
                send.setAction(Intent.ACTION_SEND);
                send.putExtra(Intent.EXTRA_STREAM, video);
                send.setType("video/mp4");
            }
            Intent chooser = Intent.createChooser(send, "Share video");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            context.startActivity(chooser);
            return "OK";
        } catch (Throwable t) {
            return "ERROR: " + t.toString();
        }
    }

    /** Shares only the exported MP4. Returns "OK" or "ERROR: …". */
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
}
