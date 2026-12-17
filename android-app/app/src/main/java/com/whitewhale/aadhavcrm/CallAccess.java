package com.whitewhale.aadhavcrm;

import android.accessibilityservice.AccessibilityService;
import android.content.ComponentName;
import android.content.Context;
import android.provider.Settings;
import android.view.accessibility.AccessibilityEvent;

/**
 * Does nothing by itself. Android lets an app hear phone calls only while one of its
 * Accessibility services is switched on, so the worker turns this on once
 * (Settings → Accessibility → Aadhav CRM call recording) and RecService can then record calls.
 * It reads no screen content.
 */
public class CallAccess extends AccessibilityService {
    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) { }

    @Override
    public void onInterrupt() { }

    static boolean isOn(Context c) {
        try {
            String list = Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (list == null) return false;
            ComponentName me = new ComponentName(c, CallAccess.class);
            for (String s : list.split(":")) {
                ComponentName cn = ComponentName.unflattenFromString(s);
                if (me.equals(cn)) return true;
            }
        } catch (Exception ignored) { }
        return false;
    }
}
