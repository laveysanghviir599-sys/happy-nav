package com.happynav.local;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 负责把 assets 解到私有目录并启动 Node。
 * Activity 和前台服务都通过 {@link #ensureStarted(Context)} 启动，synchronized + started 标记
 * 保证整个进程里只启动一次；进程被系统回收后，前台服务重启时还能把 Node 重新拉起来。
 */
public final class NodeRunner {

    private static final String TAG = "NodeSpike";
    public static final int PORT = 3000;
    private static final String ASSET_DIR = "nodejs-project";
    /* 每次发版 +0.1.0；只在版本变化时覆盖代码，用户数据由 isUserDataPath 保护 */
    private static final String ASSET_VERSION = "1.12.0";

    private static boolean started = false;
    private static boolean libsLoaded = false;

    private NodeRunner() {}

    public static synchronized void ensureStarted(Context context) {
        if (started) return;

        if (!libsLoaded) {
            // 顺序不能反：nodejni 依赖 libnode.so 里的 node::Start 符号
            System.loadLibrary("node");
            System.loadLibrary("nodejni");
            libsLoaded = true;
        }

        final Context ctx = context.getApplicationContext();
        File projectDir = new File(ctx.getFilesDir(), ASSET_DIR);
        try {
            installAssets(ctx, projectDir);
        } catch (IOException e) {
            throw new IllegalStateException("拷贝 assets 失败: " + e.getMessage(), e);
        }

        final String script = new File(projectDir, "main.js").getAbsolutePath();
        Thread nodeThread = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    MainActivity.startNode(script);
                } catch (Throwable t) {
                    Log.e(TAG, "startNode crashed", t);
                }
            }
        }, "node-main");
        nodeThread.start();

        started = true;
        Log.i(TAG, "node starting: " + script);
    }

    public static synchronized boolean isStarted() {
        return started;
    }

    /* ---------------- assets 解压：只覆盖代码，保留用户数据 ---------------- */

    /** 递归拷贝 assets；版本一致则跳过。
     *  升级（已有 .version 且版本不同）时不再整目录删除，只覆盖代码文件，
     *  data/ 与 workspace/ 里的真实数据（聊天、房间、记忆、表情、人设）原样保留。 */
    private static void installAssets(Context ctx, File destDir) throws IOException {
        File marker = new File(destDir, ".version");
        if (marker.isFile() && ASSET_VERSION.equals(readAll(marker))) {
            Log.i(TAG, "assets up-to-date, skip copy");
            return;
        }
        boolean fresh = !marker.isFile();
        copyDir(ctx.getAssets(), ASSET_DIR, destDir, "", fresh);
        writeAll(marker, ASSET_VERSION);
    }

    private static void copyDir(AssetManager am, String assetPath, File destDir, String rel, boolean fresh)
            throws IOException {
        String[] children = am.list(assetPath);
        if (children == null || children.length == 0) {
            // 单个文件
            if (destDir.isDirectory()) {
                destDir = new File(destDir, new File(assetPath).getName());
            }
            if (!fresh && isUserDataPath(rel)) {
                Log.i(TAG, "keep user data: " + rel);
                return;
            }
            copyFile(am, assetPath, destDir);
            return;
        }
        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("mkdirs failed: " + destDir);
        }
        for (String child : children) {
            String childRel = rel.isEmpty() ? child : rel + "/" + child;
            copyDir(am, assetPath + "/" + child, new File(destDir, child), childRel, fresh);
        }
    }

    /** 升级时绝不覆盖的文件（相对 nodejs-project 的路径）。
     *  data/ 是聊天记录、房间存档、上传；workspace/ 下是人设、记忆、心情、表情库。 */
    private static boolean isUserDataPath(String rel) {
        if (rel == null || rel.isEmpty()) return false;
        if (rel.equals("data") || rel.startsWith("data/")) return true;
        /* config.json 里是用户填的 AI key / TTS 配置，升级时绝不能覆盖 */
        if (rel.equals("config.json")) return true;
        if (rel.equals("workspace/AGENTS.md") || rel.equals("workspace/MEMORY.md")
                || rel.equals("workspace/chatlog.jsonl") || rel.equals("workspace/shared-state.json")
                || rel.equals("workspace/config.json")) return true;
        return rel.startsWith("workspace/data/")
                || rel.startsWith("workspace/memory/data/")
                || rel.startsWith("workspace/memes/")
                || rel.startsWith("workspace/pics/");
    }

    private static void copyFile(AssetManager am, String assetPath, File dest) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("mkdirs failed: " + parent);
        }
        InputStream in = am.open(assetPath);
        OutputStream out = new FileOutputStream(dest);
        try {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        } finally {
            try {
                in.close();
            } catch (IOException ignored) {
            }
            out.close();
        }
    }

    private static String readAll(File f) {
        try {
            InputStream in = new java.io.FileInputStream(f);
            try {
                byte[] b = new byte[(int) f.length()];
                int n = in.read(b);
                return n > 0 ? new String(b, 0, n, "UTF-8").trim() : "";
            } finally {
                in.close();
            }
        } catch (IOException e) {
            return "";
        }
    }

    private static void writeAll(File f, String text) throws IOException {
        OutputStream out = new FileOutputStream(f);
        try {
            out.write(text.getBytes("UTF-8"));
        } finally {
            out.close();
        }
    }
}
