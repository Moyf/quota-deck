#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <ServiceManagement/ServiceManagement.h>

// The shipped ad-hoc DMGs have no stable team identity across updates.
static BOOL signedApp(void) {
    NSBundle *app = NSBundle.mainBundle;
    if (![app.bundleIdentifier isEqualToString:@"io.github.moyf.quota-deck-rust"] ||
        ![app.bundlePath.pathExtension isEqualToString:@"app"] ||
        ![app.bundlePath hasPrefix:@"/Applications/"]) return NO;
    SecCodeRef code = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code)) return NO;
    CFDictionaryRef info = NULL;
    OSStatus result = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info);
    BOOL valid = !result && info && CFDictionaryContainsKey(info, kSecCodeInfoTeamIdentifier)
        && !SecCodeCheckValidity(code, kSecCSDefaultFlags, NULL);
    if (info) CFRelease(info);
    CFRelease(code);
    return valid;
}

// Keep references to macOS 13 symbols behind Clang availability checks (deployment target 11).
int qd_login(int action) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            if (action == 2) {
                [SMAppService openSystemSettingsLoginItems];
                return 3;
            }
            if (!signedApp()) return 3;
            SMAppService *item = SMAppService.mainAppService;
            if (action == 1 && ![item registerAndReturnError:NULL]) return -1;
            if (action == 0 && ![item unregisterAndReturnError:NULL]) return -1;
            switch (item.status) {
                case SMAppServiceStatusNotRegistered: return 0;
                case SMAppServiceStatusEnabled: return 1;
                case SMAppServiceStatusRequiresApproval: return 2;
                default: return 3;
            }
        }
        return 4;
    }
}
