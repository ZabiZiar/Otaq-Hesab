package af.ziar.otaqhesab;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int EXPORT_DOCUMENT = 10;
    private static final int PHOTO_DOCUMENT = 11;
    private static final int IMPORT_DOCUMENT = 12;
    private ValueCallback<Uri[]> photoPicker;
    private static final int BG = Color.rgb(12, 17, 26);
    private static final int PANEL = Color.rgb(21, 30, 44);
    private static final int TEXT = Color.rgb(242, 245, 251);
    private static final int MUTED = Color.rgb(167, 182, 204);
    private static final int WARM = Color.rgb(255, 183, 141);
    private static final int MINT = Color.rgb(120, 235, 204);

    private final Handler ui = new Handler(Looper.getMainLooper());
    private TextView statusView;
    private TextView connectionView;
    private Button start;
    private Button open;
    private Button share;
    private WebView web;
    private HotspotNetwork.Room autoRoom;
    private boolean discovery = true;
    private boolean openHostWhenReady;
    private boolean visible;
    private Button discoverButton;
    private TextView discoveryStatus;
    private int discoveryGeneration;
    private boolean probeRunning;
    private long nextProbe;
    private boolean wifiCallbackRegistered;
    private final ConnectivityManager.NetworkCallback wifiChanges = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { networkChanged(); }
        @Override public void onLinkPropertiesChanged(Network network, LinkProperties links) { networkChanged(); }
        @Override public void onLost(Network network) { networkChanged(); }
    };

    private void networkChanged() {
        ui.post(() -> {
            if (!visible) return;
            nextProbe = 0;
            ui.removeCallbacks(monitor);
            ui.post(monitor);
        });
    }
    private boolean wifiBound;
    private boolean webReady;
    private boolean webLoadFailed;
    private final ExecutorService finder = Executors.newSingleThreadExecutor();
    private File pendingFile;
    private List<String> addresses = Collections.emptyList();
    private final Runnable monitor = new Runnable() {
        @Override public void run() {
            if (web == null) {
                refreshHostCard();
                if (openHostWhenReady && running()) {
                    openHostWhenReady = false;
                    showRoom(RoomService.LOCAL_URL, true);
                }
            }
            if (visible && discovery && (web == null || autoRoom != null) && !running()
                    && !RoomService.STARTING.equals(RoomService.status)
                    && android.os.SystemClock.elapsedRealtime() >= nextProbe) discoverRoom();
            ui.postDelayed(this, 460);
        }
    };

    @Override public void onCreate(Bundle saved) {
        int theme = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        setTheme(theme == Configuration.UI_MODE_NIGHT_YES ? R.style.RoomTheme : R.style.RoomThemeLight);
        super.onCreate(saved);
        if (saved != null && saved.getString("pendingExport") != null) {
            pendingFile = new File(getCacheDir(), saved.getString("pendingExport"));
        }
        showHome();
    }

    @Override protected void onSaveInstanceState(Bundle bundle) {
        super.onSaveInstanceState(bundle);
        if (pendingFile != null) bundle.putString("pendingExport", pendingFile.getName());
    }

    @Override protected void onStart() {
        super.onStart();
        visible = true;
        getSystemService(ConnectivityManager.class).registerNetworkCallback(
                new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), wifiChanges);
        wifiCallbackRegistered = true;
        nextProbe = 0;
        ui.post(monitor);
    }

    @Override protected void onStop() {
        visible = false;
        if (wifiCallbackRegistered) {
            getSystemService(ConnectivityManager.class).unregisterNetworkCallback(wifiChanges);
            wifiCallbackRegistered = false;
        }
        discoveryGeneration++;
        ui.removeCallbacks(monitor);
        super.onStop();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable surface(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        return layout;
    }

    private TextView text(String value, int size, int color, boolean bold) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextColor(color);
        label.setTextSize(size);
        label.setGravity(Gravity.RIGHT);
        label.setLineSpacing(dp(2), 1f);
        if (bold) label.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return label;
    }

    private void add(LinearLayout layout, View child, int margin) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(margin);
        layout.addView(child, params);
    }

    private Button button(String label, boolean primary, View.OnClickListener action) {
        Button result = new Button(this);
        result.setAllCaps(false);
        result.setText(label);
        result.setTextSize(15);
        result.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        result.setMinHeight(dp(48));
        result.setTextColor(ColorStateList.valueOf(primary ? BG : TEXT));
        result.setBackground(surface(primary ? WARM : Color.rgb(41, 54, 74), 12));
        result.setPadding(dp(13), dp(7), dp(13), dp(7));
        result.setOnClickListener(action);
        return result;
    }

    private void showHome() {
        disposeWeb();
        autoRoom = null;
        if (wifiBound) {
            getSystemService(ConnectivityManager.class).bindProcessToNetwork(null);
            wifiBound = false;
        }
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout root = column();
        root.setPadding(dp(20), dp(27), dp(20), dp(24));
        scroll.addView(root);
        setContentView(scroll);

        add(root, text("اتاق حساب", 34, TEXT, true), 0);
        add(root, text("د اتاق ګډ لګښتونه او د نانوایۍ پور", 15, MUTED, false), 3);
        LinearLayout host = column();
        host.setPadding(dp(15), dp(14), dp(15), dp(15));
        host.setBackground(surface(PANEL, 18));
        add(root, host, 24);
        add(host, text("دا موبایل کوربه کړه", 21, TEXT, true), 0);
        add(host, text("Hotspot چالان کړه. ملګري دې له هماغې شبکې سره وصل شي.", 14, MUTED, false), 5);
        statusView = text(RoomService.status, 15, MINT, true);
        add(host, statusView, 13);
        connectionView = text("", 15, TEXT, false);
        connectionView.setTextIsSelectable(true);
        add(host, connectionView, 6);
        start = button("سرور چالانول", true, ignored -> toggleHost());
        open = button("زما حساب پرانیزه", false, ignored -> showRoom(RoomService.LOCAL_URL, true));
        share = button("لینک او کوډ شریکول", false, ignored -> shareConnection());
        add(host, start, 13);
        add(host, open, 8);
        add(host, share, 8);
        discoveryStatus = text("", 14, MUTED, false);
        add(root, discoveryStatus, 16);
        discoverButton = button("", false, ignored -> {
            discovery = !discovery;
            discoveryGeneration++;
            nextProbe = 0;
            reflectDiscovery();
        });
        add(root, discoverButton, 8);
        add(root, button("د براوزر لینک یا IP کارول", false, ignored -> joinDialog()), 8);
        add(root, button("SQLite بیک اپ جوړول", false, ignored -> backup()), 8);
        add(root, button("پخوانی حساب راوستل", false, ignored -> importBackup()), 8);
        refreshHostCard();
        reflectDiscovery();
    }

    private void reflectDiscovery() {
        if (discoverButton == null) return;
        discoverButton.setText(discovery ? "اتومات نښلېدل ودرول" : "اتومات نښلېدل چالانول");
        discoveryStatus.setText(discovery ? "اپ د همدې Wi-Fi د اتاق کوربه په اتومات ډول لټوي."
                : "اتومات نښلېدل اوس بند دي.");
    }

    private void discoverRoom() {
        if (probeRunning) return;
        int attempt = discoveryGeneration;
        probeRunning = true;
        ConnectivityManager connections = getSystemService(ConnectivityManager.class);
        finder.execute(() -> {
            HotspotNetwork.Room found;
            try {
                found = HotspotNetwork.findRoom(connections);
            } catch (RuntimeException ignored) {
                found = null;
            }
            final HotspotNetwork.Room candidate = found;
            ui.post(() -> {
                probeRunning = false;
                nextProbe = android.os.SystemClock.elapsedRealtime() + (candidate == null ? 600 : 2400);
                if (!visible || attempt != discoveryGeneration || !discovery || running()
                        || RoomService.STARTING.equals(RoomService.status) || candidate == null
                        || (web != null && autoRoom == null)) return;
                HotspotNetwork.Room current = autoRoom;
                boolean sameNetwork = current != null && current.network.equals(candidate.network);
                if (!sameNetwork) {
                    wifiBound = connections.bindProcessToNetwork(candidate.network);
                    if (!wifiBound) return;
                }
                autoRoom = candidate;
                if (current == null || !current.url.equals(candidate.url) || !current.id.equals(candidate.id) || webLoadFailed) {
                    showRoom(candidate.url, false);
                } else if (webReady) {
                    authorizeWeb(web, candidate.token, true);
                }
            });
        });
    }

    private boolean running() {
        return RoomService.RUNNING.equals(RoomService.status) && !RoomService.code.isEmpty();
    }

    private void refreshHostCard() {
        if (statusView == null) return;
        boolean running = running();
        statusView.setText(running && RoomService.hotspotAvailable
                ? "سرور فعال دی · اتومات نښلېدل چالان دي" : RoomService.status);
        start.setText(running ? "سرور بندول" : "سرور چالانول");
        start.setEnabled(!RoomService.STARTING.equals(RoomService.status));
        open.setEnabled(running);
        share.setEnabled(running);
        open.setAlpha(running ? 1f : .45f);
        share.setAlpha(running ? 1f : .45f);
        connectionView.setVisibility(running ? View.VISIBLE : View.GONE);
        if (!running) return;
        addresses = localLinks();
        String links = addresses.isEmpty() ? "د وصل شوي موبایل د Wi-Fi په معلوماتو کې Gateway وګورئ او :8787 ورزیات کړئ." : android.text.TextUtils.join("\n", addresses);
        String details = RoomService.hotspotAvailable
                ? "ملګري دې د Hotspot له نښلېدو وروسته خپل اپ خلاص کړي. اتاق پخپله پرانیستل کېږي."
                : "د اتاق کوډ  " + RoomService.code + "\n" + links;
        if (!details.contentEquals(connectionView.getText())) connectionView.setText(details);
    }

    private List<String> localLinks() {
        List<String> result = new ArrayList<>();
        try {
            for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nic.isUp() || nic.isLoopback()) continue;
                for (InetAddress address : Collections.list(nic.getInetAddresses())) {
                    if (address instanceof Inet4Address && address.isSiteLocalAddress()) {
                        result.add("http://" + address.getHostAddress() + ":8787/");
                    }
                }
            }
        } catch (Exception ignored) {
            // The clients can use the hotspot gateway from their Wi-Fi settings.
        }
        return result;
    }

    private void toggleHost() {
        discoveryGeneration++;
        Intent service = new Intent(this, RoomService.class);
        if (running()) {
            openHostWhenReady = false;
            stopService(service);
            return;
        }
        openHostWhenReady = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(service);
        else startService(service);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                && !getPreferences(MODE_PRIVATE).getBoolean("asked-notifications", false)) {
            getPreferences(MODE_PRIVATE).edit().putBoolean("asked-notifications", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4);
        }
    }

    private void shareConnection() {
        String links = addresses.isEmpty() ? "د Hotspot Gateway IP او پورټ 8787 وکاروه." : android.text.TextUtils.join("\n", addresses);
        Intent shareIntent = new Intent(Intent.ACTION_SEND).setType("text/plain");
        shareIntent.putExtra(Intent.EXTRA_TEXT, "اتاق حساب\n" + links + "\nکوډ: " + RoomService.code);
        startActivity(Intent.createChooser(shareIntent, "لینک او کوډ شریکول"));
    }

    private void joinDialog() {
        discovery = false;
        discoveryGeneration++;
        reflectDiscovery();
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setTextDirection(View.TEXT_DIRECTION_LTR);
        input.setHint("192.168.43.1:8787");
        LinearLayout container = column();
        container.setPadding(dp(18), 0, dp(18), 0);
        add(container, text("د کوربه IP یا د اتاق لینک ولیکه.", 14, MUTED, false), 3);
        add(container, input, 8);
        AlertDialog prompt = new AlertDialog.Builder(this).setTitle("د ملګري اتاق")
                .setView(container).setNegativeButton("بندول", null).setPositiveButton("پرانیستل", null).create();
        prompt.setOnShowListener(ignored -> prompt.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            String address = joinAddress(input.getText().toString());
            if (address == null) {
                input.setError("د کوربه محلي IP ولیکه، لکه 192.168.43.1");
                return;
            }
            prompt.dismiss();
            showRoom(address, false);
        }));
        prompt.show();
    }

    static String joinAddress(String value) {
        String clean = value.trim().replaceFirst("^http://", "").replaceFirst("/$", "");
        if (!clean.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}(:[0-9]{1,5})?")) return null;
        String[] parts = clean.split(":", 2);
        String[] octets = parts[0].split("\\.");
        int[] ip = new int[4];
        for (int i = 0; i < ip.length; i++) {
            ip[i] = Integer.parseInt(octets[i]);
            if (ip[i] > 255) return null;
        }
        boolean privateIp = ip[0] == 10 || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31)
                || (ip[0] == 192 && ip[1] == 168);
        int port = parts.length == 2 ? Integer.parseInt(parts[1]) : 8787;
        if (!privateIp || port < 1 || port > 65535) return null;
        return "http://" + ip[0] + "." + ip[1] + "." + ip[2] + "." + ip[3] + ":" + port + "/";
    }

    private void disposeWeb() {
        if (web == null) return;
        if (web.getParent() instanceof android.view.ViewGroup) {
            ((android.view.ViewGroup) web.getParent()).removeView(web);
        }
        web.destroy();
        web = null;
    }

    private void leaveRoom() {
        if (autoRoom != null) {
            discovery = false;
            discoveryGeneration++;
        }
        showHome();
    }

    private void authorizeWeb(WebView browser, String token, boolean automatic) {
        if (browser == null || token.isEmpty()) return;
        browser.evaluateJavascript(
                "window.otaqNativeJoin && window.otaqNativeJoin(" + org.json.JSONObject.quote(token) + "," + automatic + ")", null);
    }

    private void showRoom(String address, boolean ownHost) {
        disposeWeb();
        LinearLayout root = column();
        root.setBackgroundColor(BG);
        Button back = button("→ د اتاق د اتصال پاڼه", false, ignored -> leaveRoom());
        root.addView(back, new LinearLayout.LayoutParams(-1, dp(42)));
        WebView browser = new WebView(this);
        web = browser;
        webReady = false;
        webLoadFailed = false;
        android.webkit.WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        if (ownHost) browser.addJavascriptInterface(new HostExport(), "OtaqAndroid");
        else settings.setUserAgentString(settings.getUserAgentString() + " OtaqGuest");
        browser.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams options) {
                if (photoPicker != null) photoPicker.onReceiveValue(null);
                photoPicker = callback;
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE);
                try {
                    startActivityForResult(pick, PHOTO_DOCUMENT);
                } catch (android.content.ActivityNotFoundException unavailable) {
                    photoPicker = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
        Uri origin = Uri.parse(address);
        browser.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                return !"http".equals(target.getScheme()) || !origin.getHost().equals(target.getHost()) || origin.getPort() != target.getPort();
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request,
                                                  android.webkit.WebResourceError error) {
                if (view == web && request.isForMainFrame()) webLoadFailed = true;
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (view != web || !address.equals(url) || webLoadFailed) return;
                webReady = true;
                if (ownHost && running()) authorizeWeb(view, RoomService.code, false);
                else if (autoRoom != null && autoRoom.url.equals(url)) authorizeWeb(view, autoRoom.token, true);
            }
        });
        root.addView(browser, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        browser.loadUrl(address);
    }

    private class HostExport {
        @JavascriptInterface public void saveCsv(String text, String name) {
            if (text == null || name == null || text.length() > 5_000_000) return;
            runOnUiThread(() -> {
                if (pendingFile != null) return;
                try {
                    File file = File.createTempFile("room-export-", ".csv", getCacheDir());
                    try (OutputStream output = new java.io.FileOutputStream(file)) {
                        output.write(text.getBytes(StandardCharsets.UTF_8));
                    }
                    export(file, "text/csv", name.matches("Otaq-Hesab-[0-9]{4}-[0-9]{2}\\.csv") ? name : "Otaq-Hesab.csv");
                } catch (Exception error) {
                    message("CSV خوندي نه شو.");
                }
            });
        }
    }

    private void backup() {
        if (pendingFile != null) return;
        File data = new File(getFilesDir(), "data");
        if (!new File(data, "otaq-hesab.sqlite3").isFile()) {
            message("لومړی سرور چالان کړه.");
            return;
        }
        new Thread(() -> {
            try {
                String output = RoomService.python(this).getModule("android_host")
                        .callAttr("backup", data.getAbsolutePath(), getCacheDir().getAbsolutePath()).toString();
                runOnUiThread(() -> export(new File(output), "application/octet-stream", "Otaq-Hesab-Backup.sqlite3"));
            } catch (Exception error) {
                runOnUiThread(() -> message("د حساب بیک اپ جوړ نه شو."));
            }
        }, "room-backup").start();
    }

    private void export(File file, String type, String name) {
        if (pendingFile != null) {
            file.delete();
            return;
        }
        pendingFile = file;
        Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type).putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(picker, EXPORT_DOCUMENT);
        } catch (Exception error) {
            pendingFile = null;
            file.delete();
            message("د فایل د خوندي کولو ځای پیدا نه شو.");
        }
    }

    private void importBackup() {
        if (running() || RoomService.STARTING.equals(RoomService.status)) {
            message("لومړی سرور بند کړه، بیا پخوانی حساب راوړه.");
            return;
        }
        new AlertDialog.Builder(this).setTitle("پخوانی حساب راوستل")
                .setMessage("د اتاق حساب د SQLite بیک اپ فایل وټاکه. په دې نسخه کې تر لومړي ملګري ثبتولو مخکې بیک اپ راوړلای شې.")
                .setNegativeButton("بندول", null).setPositiveButton("فایل ټاکل", (dialog, which) -> {
                    Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(picker, IMPORT_DOCUMENT);
                }).show();
    }

    private void restoreBackup(Uri uri) {
        finder.execute(() -> {
            File staged = null;
            try {
                staged = File.createTempFile("room-import-", ".sqlite3", getCacheDir());
                try (InputStream input = getContentResolver().openInputStream(uri);
                     OutputStream output = new java.io.FileOutputStream(staged)) {
                    if (input == null) throw new java.io.IOException("Could not open backup");
                    byte[] buffer = new byte[8192];
                    int bytes;
                    long total = 0;
                    while ((bytes = input.read(buffer)) != -1) {
                        total += bytes;
                        if (total > 80_000_000) throw new java.io.IOException("Backup size exceeds limit");
                        output.write(buffer, 0, bytes);
                    }
                }
                File data = new File(getFilesDir(), "data");
                RoomService.python(this).getModule("android_host").callAttr("restore", data.getAbsolutePath(), staged.getAbsolutePath());
                ui.post(() -> message("پخوانی حساب راوړل شو. اوس سرور چالان کړه."));
            } catch (Exception error) {
                android.util.Log.w("OtaqBackup", "Unable to import room backup", error);
                ui.post(() -> message("بیک اپ راوړل نشو. سرور بند او سم SQLite بیک اپ وټاکه."));
            } finally {
                if (staged != null) staged.delete();
            }
        });
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == IMPORT_DOCUMENT) {
            if (result == RESULT_OK && data != null && data.getData() != null) restoreBackup(data.getData());
            return;
        }
        if (request == PHOTO_DOCUMENT) {
            if (photoPicker != null) photoPicker.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            photoPicker = null;
            return;
        }
        if (request != EXPORT_DOCUMENT || pendingFile == null) return;
        File file = pendingFile;
        pendingFile = null;
        Uri destination = data == null ? null : data.getData();
        if (result != RESULT_OK || destination == null) {
            file.delete();
            return;
        }
        new Thread(() -> {
            try (InputStream input = new java.io.FileInputStream(file);
                 OutputStream output = getContentResolver().openOutputStream(destination)) {
                if (output == null) throw new java.io.IOException("No destination");
                byte[] buffer = new byte[8192];
                int read;
                while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
                runOnUiThread(() -> message("فایل خوندي شو."));
            } catch (Exception error) {
                runOnUiThread(() -> message("فایل خوندي نه شو."));
            } finally {
                file.delete();
            }
        }, "room-export").start();
    }

    private void message(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    @Override public void onBackPressed() {
        if (web != null) leaveRoom();
        else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        finder.shutdownNow();
        if (wifiBound) getSystemService(ConnectivityManager.class).bindProcessToNetwork(null);
        disposeWeb();
        super.onDestroy();
    }
}
