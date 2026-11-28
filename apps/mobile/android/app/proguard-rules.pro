# Capacitor supplies consumer rules for reflected plugins. The exported Rust JNI symbol uses these JVM names.
-keep,allowoptimization class com.typerelay.mobile.NativeCore {
    public static native java.lang.String call(java.lang.String, java.lang.String, java.lang.String);
}
