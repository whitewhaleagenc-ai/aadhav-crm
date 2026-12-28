package com.whitewhale.aadhavcrm;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioManager;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.telecom.TelecomManager;

import java.io.File;

/**
 * Records a call made from the app.
 * Started by MainActivity just before it dials. It waits for the call to begin, records with the
 * microphone until the call ends, then saves the file and stops. MainActivity offers the newest
 * file when the worker saves the call.
 *
 * Android only lets an app hear a phone call while its Accessibility service (CallAccess) is on,
 * so this does nothing useful unless the worker has turned that on.
 */
public class RecService extends Service {
    static final String PREFS = "rec";
    private static final String CHANNEL = "callrec";
    private static final long WAIT_FOR_CALL_MS = 90_000;     // give up if the call never starts
    private static final long MAX_CALL_MS = 2 * 60 * 60_000; // stop after 2 hours whatever happens

    private final Handler h = new Handler(Looper.getMainLooper());
    private MediaRecorder rec;
    private File out;
    private String phone = "";
    private long armedAt, startedAt;
    private boolean sawCall;
    private int loudest;   // 0 for the whole call = the phone gave us silence

    /** Start recording the next call (to `phone`). */
    static void arm(Context c, String phone) {
        Intent i = new Intent(c, RecService.class).putExtra("phone", phone == null ? "" : phone);
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
        } catch (Exception ignored) { }
    }

    /** True when the app can record calls: microphone allowed and the Accessibility service is on. */
    static boolean ready(Context c) {
        return c.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED && CallAccess.isOn(c);
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground("Ready to record the call");
        if (rec != null) return START_NOT_STICKY;              // already recording – keep going
        phone = intent == null ? "" : String.valueOf(intent.getStringExtra("phone"));
        armedAt = System.currentTimeMillis();
        sawCall = false;
        h.removeCallbacksAndMessages(null);
        h.post(tick);
        return START_NOT_STICKY;
    }

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            long now = System.currentTimeMillis();
            boolean inCall = inCall();
            if (inCall && rec == null) { sawCall = true; loudest = 0; startRec(); }
            if (rec != null) try { loudest = Math.max(loudest, rec.getMaxAmplitude()); } catch (Exception ignored) { }
            if (!inCall && sawCall) { finish(); return; }                       // call ended
            if (!sawCall && now - armedAt > WAIT_FOR_CALL_MS) { finish(); return; } // never connected
            if (rec != null && now - startedAt > MAX_CALL_MS) { finish(); return; }
            h.postDelayed(this, 700);
        }
    };

    private boolean inCall() {
        try {
            if (checkSelfPermission(Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED) {
                TelecomManager tm = (TelecomManager) getSystemService(Context.TELECOM_SERVICE);
                if (tm != null) return tm.isInCall();
            }
        } catch (Exception ignored) { }
        AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        int m = am == null ? AudioManager.MODE_NORMAL : am.getMode();
        return m == AudioManager.MODE_IN_CALL || m == AudioManager.MODE_IN_COMMUNICATION;
    }

    private void startRec() {
        File dir = new File(getExternalFilesDir(null), "calls");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        cleanOld(dir);
        startedAt = System.currentTimeMillis();
        String num = phone.replaceAll("\\D", "");
        out = new File(dir, "call-" + (num.isEmpty() ? "unknown" : num) + "-" + startedAt + ".m4a");
        // Voice recognition is tuned for speech and is what most call recorders use; fall back to the plain mic.
        int[] sources = {MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC};
        for (int src : sources) {
            try {
                MediaRecorder r = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(this) : new MediaRecorder();
                r.setAudioSource(src);
                r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
                r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
                r.setAudioChannels(1);
                r.setAudioSamplingRate(44100);
                r.setAudioEncodingBitRate(64000);
                r.setOutputFile(out.getAbsolutePath());
                r.prepare();
                r.start();
                rec = r;
                goForeground("Recording the call");
                return;
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                out.delete();
            }
        }
    }

    private void finish() {
        h.removeCallbacksAndMessages(null);
        long end = System.currentTimeMillis();
        if (rec != null) {
            boolean ok = true;
            try { rec.stop(); } catch (Exception e) { ok = false; }   // stop() throws if nothing was captured
            try { rec.release(); } catch (Exception ignored) { }
            rec = null;
            if (ok && out != null && out.length() > 2048) {
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putString("path", out.getAbsolutePath())
                        .putLong("t0", startedAt).putLong("t1", end)
                        .putBoolean("silent", loudest < 60 && end - startedAt > 5000)
                        .putString("phone", phone).apply();
            } else if (out != null) {
                //noinspection ResultOfMethodCallIgnored
                out.delete();
            }
        }
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
    }

    /** Keep a week of recordings on the phone; they are already on the server once uploaded. */
    private static void cleanOld(File dir) {
        File[] fs = dir.listFiles();
        if (fs == null) return;
        long cut = System.currentTimeMillis() - 7L * 86400000L;
        for (File f : fs) if (f.lastModified() < cut) //noinspection ResultOfMethodCallIgnored
            f.delete();
    }

    /** True when the newest recording has no sound in it (many phones block call audio for other apps). */
    static boolean latestSilent(Context c) { return c.getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean("silent", false); }

    /** The newest recording made by the app since `since` (ms), or null. */
    static File latest(Context c, long since) {
        SharedPreferences p = c.getSharedPreferences(PREFS, MODE_PRIVATE);
        String path = p.getString("path", null);
        if (path == null || p.getLong("t1", 0) < since - 60_000) return null;
        File f = new File(path);
        return f.exists() && f.length() > 2048 ? f : null;
    }

    private void goForeground(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            if (nm != null && nm.getNotificationChannel(CHANNEL) == null)
                nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Call recording", NotificationManager.IMPORTANCE_LOW));
            b = new Notification.Builder(this, CHANNEL);
        } else {
            b = new Notification.Builder(this);
        }
        Notification n = b.setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle(getString(R.string.app_name)).setContentText(text).setOngoing(true).build();
        try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(7, n);
        } catch (Exception e) {
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        h.removeCallbacksAndMessages(null);
        if (rec != null) { try { rec.stop(); } catch (Exception ignored) { } try { rec.release(); } catch (Exception ignored) { } rec = null; }
        super.onDestroy();
    }
}
