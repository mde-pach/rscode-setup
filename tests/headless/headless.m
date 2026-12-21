// Loaded into the tests' copy of rscode: it never activates and never puts a window on screen.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
static void replace(Class c, SEL s, id block) {
  Method m = class_getInstanceMethod(c, s);
  if (m) class_replaceMethod(c, s, imp_implementationWithBlock(block), method_getTypeEncoding(m));
}
__attribute__((constructor)) static void headless(void) {
  unsetenv("DYLD_INSERT_LIBRARIES");  // rscode only, not the extension host and tools it starts
  Class app = NSApplication.class, window = NSWindow.class;
  Method policy = class_getInstanceMethod(app, @selector(setActivationPolicy:));
  BOOL (*setPolicy)(id, SEL, NSInteger) = (void *)method_getImplementation(policy);
  replace(app, @selector(setActivationPolicy:), ^BOOL(id self, NSInteger p) {
    return setPolicy(self, @selector(setActivationPolicy:), NSApplicationActivationPolicyProhibited); });
  replace(app, @selector(activateIgnoringOtherApps:), ^(id self, BOOL f) {});
  replace(app, NSSelectorFromString(@"activate"), ^(id self) {});
  replace(app, @selector(unhide:), ^(id self, id s) {});
  replace(app, @selector(unhideWithoutActivation), ^(id self) {});
  replace(app, @selector(requestUserAttention:), ^NSInteger(id self, NSUInteger k) { return 0; });
  replace(NSRunningApplication.class, @selector(activateWithOptions:), ^BOOL(id self, NSUInteger o) { return NO; });
  replace(window, @selector(makeKeyAndOrderFront:), ^(id self, id s) {});
  replace(window, @selector(orderFront:), ^(id self, id s) {});
  replace(window, @selector(orderFrontRegardless), ^(id self) {});
  replace(window, @selector(orderBack:), ^(id self, id s) {});
  replace(window, @selector(toggleFullScreen:), ^(id self, id s) {});
  Method order = class_getInstanceMethod(window, @selector(orderWindow:relativeTo:));
  void (*orderWindow)(id, SEL, NSInteger, NSInteger) = (void *)method_getImplementation(order);
  replace(window, @selector(orderWindow:relativeTo:), ^(id self, NSInteger mode, NSInteger other) {
    if (mode == NSWindowOut) orderWindow(self, @selector(orderWindow:relativeTo:), mode, other); });
  const char *mark = getenv("RSCODE_HEADLESS_MARK");
  if (mark) fclose(fopen(mark, "w"));
}
