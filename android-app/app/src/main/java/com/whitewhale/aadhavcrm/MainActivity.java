package com.whitewhale.aadhavcrm;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentUris;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.CallLog;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Aadhav Consultancy CRM – worker app.
 * The screens are in assets/index.html. This class adds what a web page can't do:
 * direct dialing, call length from the call log, finding the newest call recording and uploading it.
 */
public class MainActivity extends Activity {
    private static final int REQ_FILE = 11;
    private static final int REQ_PERMS = 12;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private boolean pageReady = false;
    private final List<String> queued = new ArrayList<>();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(getColor(R.color.brand));
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return openExternal(request.getUrl());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                for (String c : queued) web.evaluateJavascript(c, null);
                queued.clear();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("audio/*");
                if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Choose the call recording"), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });
        web.loadUrl("file:///android_asset/index.html");
        handleIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    /** Run JS now, or once the page has loaded. */
    private void sendJs(final String code) {
        web.post(() -> { if (pageReady) web.evaluateJavascript(code, null); else queued.add(code); });
    }

    /** aadhavcrm://call?lead=L12 (from the website) or a shared call recording. */
    private void handleIntent(Intent i) {
        if (i == null) return;
        String action = i.getAction();
        if (Intent.ACTION_VIEW.equals(action) && i.getData() != null && "aadhavcrm".equalsIgnoreCase(i.getData().getScheme())) {
            String lead = i.getData().getQueryParameter("lead");
            if (lead != null && lead.matches("[A-Za-z0-9_-]{1,40}")) sendJs("window.onDeepCall&&window.onDeepCall(" + JSONObject.quote(lead) + ")");
            i.setData(null);
        } else if (Intent.ACTION_SEND.equals(action)) {
            final Uri src = i.getParcelableExtra(Intent.EXTRA_STREAM);
            i.setAction(null);
            if (src == null) return;
            new Thread(() -> {
                String name = "recording.m4a";
                try (Cursor c = getContentResolver().query(src, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0);
                } catch (Exception ignored) { }
                name = name.replaceAll("[^A-Za-z0-9._ -]", "_");
                try {
                    File dir = new File(getCacheDir(), "shared");
                    dir.mkdirs();
                    File[] old = dir.listFiles();
                    if (old != null) for (File f : old) if (System.currentTimeMillis() - f.lastModified() > 86400000L) f.delete();
                    File out = new File(dir, System.currentTimeMillis() + "-" + name);
                    long size = 0;
                    try (InputStream in = getContentResolver().openInputStream(src); OutputStream os = new FileOutputStream(out)) {
                        byte[] buf = new byte[65536]; int n;
                        while ((n = in.read(buf)) > 0) { os.write(buf, 0, n); size += n; if (size > 200L * 1024 * 1024) throw new IOException("too big"); }
                    }
                    JSONObject o = new JSONObject();
                    o.put("uri", Uri.fromFile(out).toString());
                    o.put("name", name);
                    o.put("size", size);
                    sendJs("window.onSharedAudio&&window.onSharedAudio(" + JSONObject.quote(o.toString()) + ")");
                } catch (Exception e) {
                    sendJs("window.onSharedAudio&&window.onSharedAudio('')");
                }
            }).start();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) {
            web.onResume();
            js("window.onAppResume&&window.onAppResume()");
        }
    }

    @Override
    protected void onPause() {
        if (web != null) {
            js("window.onAppPause&&window.onAppPause()");
            web.onPause();
        }
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.onBack?String(window.onBack()):'false'", value -> {
            if (value == null || !value.contains("true")) moveTaskToBack(true);
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    int n = Math.min(10, data.getClipData().getItemCount());
                    result = new Uri[n];
                    for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) result = new Uri[]{data.getData()};
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
    }

    private void js(final String code) {
        web.post(() -> web.evaluateJavascript(code, null));
    }

    private boolean openExternal(Uri uri) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (scheme.equals("file")) return false;
        try {
            Intent i = new Intent(scheme.equals("tel") ? Intent.ACTION_DIAL : Intent.ACTION_VIEW, uri);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            js("window.toast&&toast('No app on this phone can open that')");
        }
        return true;
    }

    private boolean has(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private String audioPermission() {
        return Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_AUDIO : Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    /** Permissions this build asks for (the Crescora app has no recording ones). */
    private boolean declared(String p) {
        try {
            String[] a = getPackageManager().getPackageInfo(getPackageName(), PackageManager.GET_PERMISSIONS).requestedPermissions;
            return a != null && java.util.Arrays.asList(a).contains(p);
        } catch (Exception e) {
            return true;
        }
    }

    /** Everything the app needs, asked together right after login. */
    private void askPerms() {
        String[] wanted = {Manifest.permission.CALL_PHONE, Manifest.permission.READ_PHONE_STATE, Manifest.permission.READ_CALL_LOG,
                Manifest.permission.RECORD_AUDIO, audioPermission()};
        List<String> missing = new ArrayList<>();
        for (String p : wanted) if (declared(p) && !has(p)) missing.add(p);
        if (Build.VERSION.SDK_INT >= 33 && declared(Manifest.permission.POST_NOTIFICATIONS) && !has(Manifest.permission.POST_NOTIFICATIONS)) missing.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!missing.isEmpty()) requestPermissions(missing.toArray(new String[0]), REQ_PERMS);
    }

    private void doDial(String phone) {
        Uri tel = Uri.parse("tel:" + phone);
        if (RecService.ready(this)) RecService.arm(this, phone);   // record this call in the app
        try {
            startActivity(new Intent(has(Manifest.permission.CALL_PHONE) ? Intent.ACTION_CALL : Intent.ACTION_DIAL, tel));
        } catch (Exception e) {
            try {
                startActivity(new Intent(Intent.ACTION_DIAL, tel));
            } catch (Exception ignored) {
                js("window.toast&&toast('Could not open the phone dialer')");
            }
        }
    }

    private static String last10(String phone) {
        String d = phone == null ? "" : phone.replaceAll("\\D", "");
        return d.length() > 10 ? d.substring(d.length() - 10) : d;
    }

    /** Seconds of the newest call to this number since `since` (ms), or -1 if not found / no permission. */
    private long lastCallDuration(String phone, long since) {
        if (!has(Manifest.permission.READ_CALL_LOG)) return -1;
        String want = last10(phone);
        String[] cols = {CallLog.Calls.NUMBER, CallLog.Calls.DURATION, CallLog.Calls.DATE};
        try (Cursor c = getContentResolver().query(CallLog.Calls.CONTENT_URI, cols, CallLog.Calls.DATE + ">=?",
                new String[]{String.valueOf(since - 60000)}, CallLog.Calls.DATE + " DESC")) {
            if (c == null) return -1;
            while (c.moveToNext()) {
                String num = last10(c.getString(0));
                if (!want.isEmpty() && num.equals(want)) return c.getLong(1);
            }
        } catch (Exception e) {
            return -1;
        }
        return -1;
    }

    /** Newest audio file added since `since` (ms), preferring call-recording folders. JSON {uri,name,size} or "". */
    private String latestRecording(long since) {
        if (!has(audioPermission())) return ownRecording(since);
        Uri base = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
        String folderCol = Build.VERSION.SDK_INT >= 29 ? MediaStore.MediaColumns.RELATIVE_PATH : MediaStore.MediaColumns.DATA;
        String[] cols = {MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE, folderCol};
        long id = -1, size = 0;
        String name = null;
        boolean found = false;
        try (Cursor c = getContentResolver().query(base, cols, MediaStore.MediaColumns.DATE_ADDED + ">=?",
                new String[]{String.valueOf(since / 1000 - 30)}, MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
            if (c == null) return "";
            while (c.moveToNext()) {
                String n = c.getString(1), folder = c.getString(3);
                String hay = ((n == null ? "" : n) + " " + (folder == null ? "" : folder)).toLowerCase(Locale.ROOT);
                boolean callish = hay.contains("call") || hay.contains("record");
                if (id == -1 || callish) {
                    id = c.getLong(0);
                    name = n;
                    size = c.getLong(2);
                    if (callish) { found = true; break; }
                }
            }
        } catch (Exception e) {
            return ownRecording(since);
        }
        if (!found) { String own = ownRecording(since); if (!own.isEmpty()) return own; }   // phone saved nothing – use the app's recording
        if (id == -1) return "";
        try {
            JSONObject o = new JSONObject();
            o.put("uri", ContentUris.withAppendedId(base, id).toString());
            o.put("name", name == null ? "recording.m4a" : name);
            o.put("size", size);
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    /** The recording the app made itself (RecService), as JSON {uri,name,size,own}, or "". */
    private String ownRecording(long since) {
        File f = RecService.latest(this, since);
        if (f == null) return "";
        try {
            JSONObject o = new JSONObject();
            o.put("uri", Uri.fromFile(f).toString());
            o.put("name", f.getName());
            o.put("size", f.length());
            o.put("own", true);
            if (RecService.latestSilent(this)) o.put("silent", true);
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    /** {acc, mic, phone}: Accessibility service on, microphone allowed, call state allowed. */
    private String recStatus() {
        try {
            JSONObject o = new JSONObject();
            o.put("acc", CallAccess.isOn(this));
            o.put("mic", has(Manifest.permission.RECORD_AUDIO));
            o.put("phone", has(Manifest.permission.READ_PHONE_STATE));
            o.put("call", has(Manifest.permission.CALL_PHONE));
            o.put("log", has(Manifest.permission.READ_CALL_LOG));
            o.put("files", has(audioPermission()));
            o.put("notif", Build.VERSION.SDK_INT < 33 || has(Manifest.permission.POST_NOTIFICATIONS));
            return o.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    private void askRecPerms() {
        List<String> missing = new ArrayList<>();
        if (!has(Manifest.permission.RECORD_AUDIO)) missing.add(Manifest.permission.RECORD_AUDIO);
        if (!has(Manifest.permission.READ_PHONE_STATE)) missing.add(Manifest.permission.READ_PHONE_STATE);
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) missing.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!missing.isEmpty()) requestPermissions(missing.toArray(new String[0]), REQ_PERMS);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        boolean blocked = false;   // denied for good: Android will not show the question again
        for (int i = 0; i < permissions.length && i < results.length; i++)
            if (results[i] != PackageManager.PERMISSION_GRANTED && !shouldShowRequestPermissionRationale(permissions[i])) blocked = true;
        js("window.onRecStatus&&window.onRecStatus(" + blocked + ")");
    }

    private static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toString("UTF-8");
    }

    private void doUpload(String url, String token, String uriText, String name, String field, long t) {
        boolean ok = false;
        String msg;
        HttpURLConnection conn = null;
        try {
            Uri uri = Uri.parse(uriText);
            String mime = getContentResolver().getType(uri);
            if (mime == null) mime = "audio/mp4";
            String boundary = "----aadhav" + System.currentTimeMillis();
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setDoOutput(true);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(180000);
            conn.setChunkedStreamingMode(64 * 1024);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            String safeName = name.replaceAll("[\"\\r\\n]", "_");
            try (OutputStream out = conn.getOutputStream(); InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) throw new IOException("Can't open the recording");
                if (t > 0) out.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"t\"\r\n\r\n" + t + "\r\n").getBytes("UTF-8"));
                out.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + field + "\"; filename=\"" + safeName
                        + "\"\r\nContent-Type: " + mime + "\r\n\r\n").getBytes("UTF-8"));
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                out.write(("\r\n--" + boundary + "--\r\n").getBytes("UTF-8"));
            }
            int code = conn.getResponseCode();
            String body = readAll(code < 400 ? conn.getInputStream() : conn.getErrorStream());
            JSONObject j = body.isEmpty() ? new JSONObject() : new JSONObject(body);
            ok = code < 400;
            msg = ok ? j.optString("msg", "Recording uploaded") : j.optString("error", "Upload failed");
        } catch (Exception e) {
            msg = "Upload failed – check your internet";
        } finally {
            if (conn != null) conn.disconnect();
        }
        js("window.onUpload&&window.onUpload(" + ok + "," + JSONObject.quote(msg) + ")");
    }

    /** Methods the page can call as window.Android.* */
    public class Bridge {
        @JavascriptInterface
        public String version() {
            return "1.19";
        }

        @JavascriptInterface
        public void askPermissions() {
            runOnUiThread(MainActivity.this::askPerms);
        }

        @JavascriptInterface
        public void dial(final String phone) {
            runOnUiThread(() -> doDial(phone));
        }

        @JavascriptInterface
        public void openUrl(final String url) {
            runOnUiThread(() -> openExternal(Uri.parse(url)));
        }

        @JavascriptInterface
        public long callDuration(String phone, long since) {
            return lastCallDuration(phone, since);
        }

        @JavascriptInterface
        public String findRecording(long since, String phone) {
            return latestRecording(since);
        }

        @JavascriptInterface
        public String recStatus() {
            return MainActivity.this.recStatus();
        }

        @JavascriptInterface
        public void askRecPermissions() {
            runOnUiThread(MainActivity.this::askRecPerms);
        }

        @JavascriptInterface
        public void openAppSettings() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null)));
                } catch (Exception e) {
                    js("window.toast&&toast('Open Settings → Apps on your phone')");
                }
            });
        }

        @JavascriptInterface
        public void openAccessibility() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                } catch (Exception e) {
                    js("window.toast&&toast('Open Settings → Accessibility on your phone')");
                }
            });
        }

        /** Upload to the lead's recordings (Crescora: no call row). Field "files", time `t`. */
        @JavascriptInterface
        public void uploadLead(final String url, final String token, final String uri, final String name, final long t) {
            new Thread(() -> doUpload(url, token, uri, name, "files", t)).start();
        }

        @JavascriptInterface
        public void upload(final String url, final String token, final String uri, final String name) {
            new Thread(() -> doUpload(url, token, uri, name, "file", 0)).start();
        }
    }
}
