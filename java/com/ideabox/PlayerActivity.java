package com.ideabox;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.widget.MediaController;
import android.widget.VideoView;

/** Full-screen in-app player for a compiled narrated explainer MP4. */
public class PlayerActivity extends Activity {
    public static final String EXTRA_VIDEO_PATH = "video_path";

    private VideoView videoView;
    private boolean prepared;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        String path = getIntent().getStringExtra(EXTRA_VIDEO_PATH);
        videoView = new VideoView(this);
        videoView.setBackgroundColor(Color.BLACK);
        setContentView(videoView);

        MediaController controller = new MediaController(this);
        controller.setAnchorView(videoView);
        videoView.setMediaController(controller);

        if (path == null || path.isEmpty()) {
            finish();
            return;
        }
        videoView.setVideoPath(path);
        videoView.setOnPreparedListener(mp -> {
            prepared = true;
            videoView.start();
        });
        videoView.setOnCompletionListener(mp -> prepared = false);
        videoView.setOnErrorListener((mp, what, extra) -> {
            finish();
            return true;
        });
        videoView.requestFocus();
    }

    private void hideSystemBars() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (videoView != null && videoView.isPlaying()) {
            videoView.pause();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        if (videoView != null && prepared && !videoView.isPlaying()
                && videoView.getCurrentPosition() > 0
                && videoView.getCurrentPosition() < videoView.getDuration()) {
            videoView.start();
        }
    }

    @Override
    protected void onDestroy() {
        if (videoView != null) {
            videoView.stopPlayback();
        }
        super.onDestroy();
    }
}
