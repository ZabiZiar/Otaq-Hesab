package af.ziar.otaqhesab;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.IBinder;
import android.util.Log;

import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class RoomService extends Service {
    static final String STOP = "af.ziar.otaqhesab.STOP";
    static final String LOCAL_URL = "http://127.0.0.1:8787/";
    static final String IDLE = "سرور بند دی";
    static final String STARTING = "سرور چالانېږي…";
    static final String RUNNING = "سرور فعال دی";
    private static final String CHANNEL = "room-host";
    private static final int NOTICE = 7;

    private static final ExecutorService worker = Executors.newSingleThreadExecutor();
    static volatile String status = IDLE;
    static volatile String code = "";
    static volatile boolean hotspotAvailable;
    private volatile boolean stopping;
    private final Handler networkTimer = new Handler(Looper.getMainLooper());
    private String previousRoutes = "";
    private final Runnable updateRoutes = new Runnable() {
        @Override public void run() {
            if (stopping) return;
            if (RUNNING.equals(status)) {
                String routes = HotspotNetwork.hostRoutes(getSystemService(ConnectivityManager.class));
                if (!routes.equals(previousRoutes)) {
                    previousRoutes = routes;
                    hotspotAvailable = !routes.isEmpty();
                    worker.execute(() -> {
                        if (!stopping) python(RoomService.this).getModule("android_host").callAttr("set_hotspot_routes", routes);
                    });
                }
            }
            networkTimer.postDelayed(this, 700);
        }
    };

    static Python python(Context context) {
        synchronized (Python.class) {
            if (!Python.isStarted()) {
                Python.start(new AndroidPlatform(context.getApplicationContext()));
            }
            return Python.getInstance();
        }
    }

    private File installWebFiles() throws IOException {
        File web = new File(getFilesDir(), "web");
        if (!web.isDirectory() && !web.mkdirs()) {
            throw new IOException("Unable to create Web asset directory");
        }
        byte[] buffer = new byte[8192];
        for (String file : new String[]{"index.html", "app.css", "app.js", "room.js", "details.js", "logo.svg"}) {
            try (InputStream input = getAssets().open(file);
                 OutputStream output = new java.io.FileOutputStream(new File(web, file))) {
                int count;
                while ((count = input.read(buffer)) != -1) {
                    output.write(buffer, 0, count);
                }
            }
        }
        return web;
    }

    private Notification notification(String description) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "اتاق حساب", NotificationManager.IMPORTANCE_LOW));
            builder = new Notification.Builder(this, CHANNEL);
        } else {
            builder = new Notification.Builder(this);
        }
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 1, new Intent(this, MainActivity.class), flags);
        Intent stopIntent = new Intent(this, RoomService.class).setAction(STOP);
        PendingIntent stop = PendingIntent.getService(this, 2, stopIntent, flags);
        return builder.setSmallIcon(R.drawable.ic_room)
                .setContentTitle("اتاق حساب")
                .setContentText(description)
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(null, "سرور بندول", stop).build())
                .build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (STARTING.equals(status) || RUNNING.equals(status)) {
            return START_NOT_STICKY;
        }
        status = STARTING;
        startForeground(NOTICE, notification(STARTING));
        networkTimer.post(updateRoutes);
        worker.execute(() -> {
            try {
                String routes = HotspotNetwork.hostRoutes(getSystemService(ConnectivityManager.class));
                File web = installWebFiles();
                File data = new File(getFilesDir(), "data");
                String roomCode = python(this).getModule("android_host")
                        .callAttr("start", data.getAbsolutePath(), web.getAbsolutePath(), routes).toString();
                if (!stopping) {
                    code = roomCode;
                    previousRoutes = routes;
                    hotspotAvailable = !routes.isEmpty();
                    status = RUNNING;
                    getSystemService(NotificationManager.class).notify(NOTICE, notification(RUNNING));
                }
            } catch (Exception error) {
                Log.e("RoomService", "Could not start room server", error);
                if (!stopping) {
                    status = "سرور چالان نه شو. که پورټ 8787 بوخت وي، بل پروګرام بند کړئ.";
                    stopSelf();
                }
            }
        });
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        stopping = true;
        networkTimer.removeCallbacks(updateRoutes);
        hotspotAvailable = false;
        code = "";
        if (RUNNING.equals(status) || STARTING.equals(status)) status = IDLE;
        stopForeground(STOP_FOREGROUND_REMOVE);
        worker.execute(() -> {
            if (Python.isStarted()) {
                try {
                    Python.getInstance().getModule("android_host").callAttr("stop");
                } catch (Exception error) {
                    Log.e("RoomService", "Could not stop room server", error);
                }
            }
        });
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
