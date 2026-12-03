package app.audiostream.listener;

import android.app.Activity;
import android.content.Intent;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.WindowManager;
import android.widget.Toast;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.NotFoundException;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.qrcode.QRCodeReader;
import com.google.zxing.common.HybridBinarizer;

@SuppressWarnings("deprecation")
public final class QrScanner extends Activity implements SurfaceHolder.Callback {
    private Camera camera;
    private SurfaceHolder readySurface;
    private boolean resumed;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setTitle("Scan AudioStream pairing QR");
        SurfaceView preview = new SurfaceView(this);
        preview.setContentDescription("Camera preview for pairing QR code");
        preview.getHolder().addCallback(this);
        setContentView(preview);
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        startCamera();
    }

    @Override protected void onPause() {
        resumed = false;
        closeCamera();
        super.onPause();
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        readySurface = holder;
        startCamera();
    }

    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}

    @Override public void surfaceDestroyed(SurfaceHolder holder) {
        readySurface = null;
        closeCamera();
    }

    private void startCamera() {
        if (!resumed || readySurface == null || camera != null) return;
        try {
            camera = Camera.open();
            if (camera == null) throw new IllegalStateException("No camera");
            camera.setDisplayOrientation(90);
            Camera.Parameters parameters = camera.getParameters();
            var supported = parameters.getSupportedFocusModes();
            if (supported != null && supported.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                parameters.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
                camera.setParameters(parameters);
            }
            Camera.Size size = camera.getParameters().getPreviewSize();
            camera.setPreviewDisplay(readySurface);
            camera.setPreviewCallback((data, ignored) -> decode(data, size));
            camera.startPreview();
        } catch (Exception error) {
            closeCamera();
            Toast.makeText(this, "Camera unavailable. Enter the server URL instead.", Toast.LENGTH_LONG).show();
            finish();
        }
    }

    private void decode(byte[] data, Camera.Size size) {
        var source = new PlanarYUVLuminanceSource(data, size.width, size.height,
                0, 0, size.width, size.height, false);
        var bitmap = new BinaryBitmap(new HybridBinarizer(source));
        try {
            String pairing = new QRCodeReader().decode(bitmap).getText();
            closeCamera();
            setResult(RESULT_OK, new Intent().putExtra("pairing", pairing));
            finish();
        } catch (NotFoundException | com.google.zxing.ChecksumException | com.google.zxing.FormatException ignored) {
            // Wait for the next preview frame.
        }
    }

    private void closeCamera() {
        if (camera == null) return;
        camera.setPreviewCallback(null);
        camera.release();
        camera = null;
    }
}
