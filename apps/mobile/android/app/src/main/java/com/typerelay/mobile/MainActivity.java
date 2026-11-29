package com.typerelay.mobile;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import androidx.core.view.WindowCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            WindowCompat.enableEdgeToEdge(getWindow());
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                getWindow().setNavigationBarContrastEnforced(true);
            } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                // Android 7 uses light navigation icons even over a light app.
                getWindow().setNavigationBarColor(Color.rgb(40, 42, 46));
            }
        }
        registerPlugin(TypeRelayPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
