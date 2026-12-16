#!/usr/bin/env bash
# 最小手写 APK 构建脚本：aapt2 → javac → clang++(多 ABI) → d8 → 打包 → zipalign → apksigner
# 用法：bash build.sh        （产物：build/happy-nav-local-1.12.apk）
#
# 注意：javac/d8/aapt2 等是原生 Windows 程序，不认 Git Bash 的 /c/... /d/... 路径，
#       所以脚本先 cd 到工程根、统一用相对路径，SDK 绝对路径用 cygpath -w 转换。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

APP="app"
BUILD="build"
GEN="$BUILD/gen"
CLASSES="$BUILD/classes"
DEX="$BUILD/dex"
LIBS_ROOT="$APP/jniLibs"

SDKROOT="/c/Users/Lenovo/android-build"
JDK="$SDKROOT/jdk/jdk-17.0.21+9"
BT="$SDKROOT/bt/android-14"
PLATFORM="$SDKROOT/plat/android-34"
NDK="$SDKROOT/ndk/android-ndk-r26d"
TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin"
NODEJS_MOBILE_BIN="$SDKROOT/dl/nm/bin"

export JAVA_HOME="$JDK"
export PATH="$JDK/bin:$PATH"

WIN_JAR="$(cygpath -w "$PLATFORM/android.jar")"

APK_UNSIGNED="$BUILD/app-unsigned.apk"
APK_ALIGNED="$BUILD/app-aligned.apk"
APK_OUT="$BUILD/happy-nav-local-1.12.apk"
KS="$BUILD/spike.keystore"
KS_PASS="${KS_PASS:-}"
if [ -z "$KS_PASS" ] && [ -f .env ]; then . ./.env; fi
KS_ALIAS="spike"
# 1.4 起必须始终是这张证书，否则老用户只能卸载重装（本地数据会没）
EXPECT_CERT_SHA256="7fd17b8b480012e54407b1d689ae57fef330e24787e2b6b5211b4129e5d561ff"

# 单包携带 3 个 ABI：arm64 手机、2016 前后的 32 位老机/平板、x86_64 模拟器
ABIS="arm64-v8a armeabi-v7a x86_64"

step() { printf '\n== %s ==\n' "$*"; }

abi_cxx() {
  case "$1" in
    arm64-v8a)   echo "aarch64-linux-android24-clang++" ;;
    armeabi-v7a) echo "armv7a-linux-androideabi24-clang++" ;;
    x86_64)      echo "x86_64-linux-android24-clang++" ;;
    *) echo "" ;;
  esac
}

abi_sysroot() {
  case "$1" in
    arm64-v8a)   echo "aarch64-linux-android" ;;
    armeabi-v7a) echo "arm-linux-androideabi" ;;
    x86_64)      echo "x86_64-linux-android" ;;
    *) echo "" ;;
  esac
}

# ---------- 0. 前置检查 ----------
step "0/8 前置检查"
[ -f "$APP/include/node/node.h" ] || { echo "缺少 $APP/include/node/node.h（从 nodejs-mobile 包拷贝 include/node/）"; exit 1; }
[ -f "$JDK/bin/javac.exe" ] || { echo "找不到 javac: $JDK"; exit 1; }
for abi in $ABIS; do
  d="$LIBS_ROOT/$abi"
  mkdir -p "$d"
  if [ ! -f "$d/libnode.so" ]; then
    if [ -f "$NODEJS_MOBILE_BIN/$abi/libnode.so" ]; then
      cp "$NODEJS_MOBILE_BIN/$abi/libnode.so" "$d/libnode.so"
      echo "已从 nodejs-mobile 拷贝 $abi/libnode.so"
    else
      echo "缺少 $d/libnode.so（从 nodejs-mobile 包拷贝 $abi/libnode.so）"; exit 1
    fi
  fi
  sysabi="$(abi_sysroot "$abi")"
  if [ ! -f "$d/libc++_shared.so" ]; then
    cp "$NDK/toolchains/llvm/prebuilt/windows-x86_64/sysroot/usr/lib/$sysabi/libc++_shared.so" "$d/"
    echo "已从 NDK 拷贝 $abi/libc++_shared.so"
  fi
done
ls -lh "$LIBS_ROOT"/*/*.so

rm -rf "$GEN" "$CLASSES" "$DEX"
mkdir -p "$GEN" "$CLASSES" "$DEX"

# ---------- 1. 资源 & 清单 ----------
step "1/8 aapt2 compile + link"
"$BT/aapt2.exe" compile --dir "$APP/res" -o "$BUILD/res.zip"
"$BT/aapt2.exe" link \
  -o "$BUILD/base.apk" \
  -I "$WIN_JAR" \
  --manifest "$APP/AndroidManifest.xml" \
  --java "$GEN" \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  --version-code 13 --version-name "1.12" \
  "$BUILD/res.zip"
echo "base.apk: $(du -h "$BUILD/base.apk" | cut -f1)"

# ---------- 2. javac ----------
step "2/8 javac"
find "$APP/src" "$GEN" -name '*.java' > "$BUILD/sources.txt"
echo "java 源文件数: $(wc -l < "$BUILD/sources.txt")"
"$JDK/bin/javac.exe" -encoding UTF-8 -source 17 -target 17 \
  -classpath "$WIN_JAR" \
  -d "$(cygpath -w "$CLASSES")" \
  "@$BUILD/sources.txt"
echo "class 文件数: $(find "$CLASSES" -name '*.class' | wc -l)"

# ---------- 3. d8 ----------
step "3/8 d8 (dex)"
find "$CLASSES" -name '*.class' > "$BUILD/classes.txt"
"$BT/d8.bat" --release --min-api 24 --lib "$WIN_JAR" \
  --output "$(cygpath -w "$DEX")" "@$BUILD/classes.txt"
ls -lh "$DEX/classes.dex"

# ---------- 4. NDK 编译 JNI（每个 ABI 一份） ----------
step "4/8 clang++ (libnodejni.so × ABI)"
for abi in $ABIS; do
  d="$LIBS_ROOT/$abi"
  CXX="$TOOLCHAIN/$(abi_cxx "$abi").cmd"
  [ -f "$CXX" ] || CXX="$TOOLCHAIN/$(abi_cxx "$abi")"
  [ -f "$CXX" ] || { echo "找不到 NDK clang++: $CXX"; exit 1; }
  echo "编译 $abi: $CXX"
  "$CXX" -shared -fPIC -O2 -s \
    -I "$APP/include" -I "$APP/include/node" \
    -o "$d/libnodejni.so" \
    "$APP/jni/native-lib.cpp" \
    -L "$d" -lnode -llog \
    -Wl,-z,max-page-size=16384
done
ls -lh "$LIBS_ROOT"/*/*.so

# ---------- 5. 打包 ----------
step "5/8 打包 APK (python zipfile, .so 不压缩)"
python tools/pack_apk.py \
  --base "$BUILD/base.apk" \
  --dex "$DEX/classes.dex" \
  --libs-root "$LIBS_ROOT" \
  --assets "$APP/assets" \
  --out "$APK_UNSIGNED"
ls -lh "$APK_UNSIGNED"

# ---------- 6. zipalign ----------
step "6/8 zipalign"
"$BT/zipalign.exe" -p -f 4 "$APK_UNSIGNED" "$APK_ALIGNED"
"$BT/zipalign.exe" -c -p 4 "$APK_ALIGNED" && echo "zipalign 校验通过"

# ---------- 7. keystore ----------
step "7/8 keystore"
if [ ! -f "$KS" ]; then
  echo "!!! 找不到签名密钥 $KS"
  echo "!!! 禁止自动重新生成：换签名会让老用户必须卸载重装，本地聊天/记忆会被清空。"
  echo "!!! 请从备份恢复 keystore 后再构建。"
  exit 1
fi
[ -n "$KS_PASS" ] || { echo "!!! 缺少签名密码：在 clients/android-local/.env 写 KS_PASS=... 或 export KS_PASS"; exit 1; }
echo "复用已有 $KS（不会重新生成）"

# ---------- 8. 签名 & 验收 ----------
step "8/8 apksigner sign + verify"
"$BT/apksigner.bat" sign \
  --ks "$KS" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --min-sdk-version 24 \
  --out "$APK_OUT" "$APK_ALIGNED"
"$BT/apksigner.bat" verify --print-certs "$APK_OUT" | head -6

CERT_SHA256="$("$BT/apksigner.bat" verify --print-certs "$APK_OUT" | grep -m1 'certificate SHA-256 digest:' | awk '{print $NF}')"
if [ "$CERT_SHA256" != "$EXPECT_CERT_SHA256" ]; then
  echo "!!! 签名证书与 1.4/1.5 不一致：$CERT_SHA256"
  echo "!!! 期望：$EXPECT_CERT_SHA256"
  echo "!!! 已中止发布，避免老用户被迫卸载重装。"
  exit 1
fi
echo "签名证书校验通过：$CERT_SHA256"

echo
echo "------ 产物 ------"
ls -lh "$APK_OUT"
"$BT/aapt2.exe" dump badging "$APK_OUT" | grep -E "^package|native-code|application-label|sdkVersion|targetSdkVersion|launchable-activity"
"$BT/aapt2.exe" dump permissions "$APK_OUT" | grep -E "FOREGROUND_SERVICE|POST_NOTIFICATIONS|RECORD_AUDIO|INTERNET"
