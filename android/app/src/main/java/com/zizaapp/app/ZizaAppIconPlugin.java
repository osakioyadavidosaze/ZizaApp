package com.zizaapp.app;

import android.content.ComponentName;
import android.content.pm.PackageManager;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ZizaAppIcon")
public class ZizaAppIconPlugin extends Plugin {
    private static final String[] ALIASES = {
        "MainActivityAliasDefault",
        "MainActivityAliasGold",
        "MainActivityAliasStealth",
        "MainActivityAliasNeon"
    };

    @PluginMethod
    public void setIcon(PluginCall call) {
        String icon = call.getString("icon");
        String selectedAlias;
        if ("default".equals(icon)) {
            selectedAlias = ALIASES[0];
        } else if ("gold".equals(icon)) {
            selectedAlias = ALIASES[1];
        } else if ("stealth".equals(icon)) {
            selectedAlias = ALIASES[2];
        } else if ("neon".equals(icon)) {
            selectedAlias = ALIASES[3];
        } else {
            call.reject("Unsupported Ziza app icon.");
            return;
        }

        PackageManager packageManager = getContext().getPackageManager();
        for (String alias : ALIASES) {
            ComponentName component = new ComponentName(
                getContext(),
                getContext().getPackageName() + "." + alias
            );
            int state = alias.equals(selectedAlias)
                ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                : PackageManager.COMPONENT_ENABLED_STATE_DISABLED;
            packageManager.setComponentEnabledSetting(
                component,
                state,
                PackageManager.DONT_KILL_APP
            );
        }
        call.resolve();
    }
}
