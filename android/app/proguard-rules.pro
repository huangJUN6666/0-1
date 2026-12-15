# 0-1 混淆规则
# R8 默认会保留 Manifest 里声明的组件（MainActivity）和 BuildConfig；
# 工程没有反射、JNI、@JavascriptInterface，不需要额外的 -keep。
# 这里只保留行号信息，方便线上崩溃时定位（类名仍然是混淆后的）。
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
