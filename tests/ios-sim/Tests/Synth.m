#import "Synth.h"
#import <XCTest/XCTest.h>
#import <objc/runtime.h>
@interface NSObject (VTPrivate)
- (instancetype)initForTouchAtPoint:(CGPoint)p offset:(double)o;
- (instancetype)initForTextInput;
- (void)moveToPoint:(CGPoint)p atOffset:(double)o;
- (void)liftUpAtOffset:(double)o;
- (void)typeText:(NSString *)t atOffset:(double)o typingSpeed:(NSUInteger)s shouldRedact:(BOOL)r;
- (instancetype)initWithName:(NSString *)n interfaceOrientation:(NSInteger)o;
- (void)addPointerEventPath:(id)p;
- (BOOL)synthesizeWithError:(NSError **)e;
@end
@implementation Synth
// XCTest also waits for a still page before a rotation or a system tap, and one with any
// endless animation never is. ios.py waits for what it needs itself.
+ (void)load {
  Class c = NSClassFromString(@"XCUIApplicationProcess");
  SEL one = NSSelectorFromString(@"waitForQuiescenceIncludingAnimationsIdle:"), two = NSSelectorFromString(@"waitForQuiescenceIncludingAnimationsIdle:isPreEvent:");
  Method m = class_getInstanceMethod(c, one);
  if (m) method_setImplementation(m, imp_implementationWithBlock(^(id p, BOOL a) {}));
  m = class_getInstanceMethod(c, two);
  if (m) method_setImplementation(m, imp_implementationWithBlock(^(id p, BOOL a, BOOL b) {}));
}
+ (NSString *)send:(NSArray *)paths orientation:(NSInteger)o {
  @try {
    id rec = [[NSClassFromString(@"XCSynthesizedEventRecord") alloc] initWithName:@"vt" interfaceOrientation:o];
    for (id p in paths) [rec addPointerEventPath:p];
    NSError *e = nil;
    if (![rec synthesizeWithError:&e]) return e.localizedDescription ?: @"failed";
    return @"";
  } @catch (NSException *x) { return x.reason ?: x.name; }
}
+ (NSString *)touch:(NSArray *)fingers orientation:(NSInteger)o {
  NSMutableArray *paths = [NSMutableArray array];
  for (NSArray *pts in fingers) {
    CGPoint (^at)(NSArray *) = ^(NSArray *q) { return CGPointMake([q[0] doubleValue], [q[1] doubleValue]); };
    id p = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTouchAtPoint:at(pts[0]) offset:[pts[0][2] doubleValue]];
    for (NSUInteger i = 1; i < pts.count; i++) if (![pts[i][0] isEqual:pts[i-1][0]] || ![pts[i][1] isEqual:pts[i-1][1]]) [p moveToPoint:at(pts[i]) atOffset:[pts[i][2] doubleValue]];
    [p liftUpAtOffset:[pts.lastObject[2] doubleValue]];
    [paths addObject:p];
  }
  return [self send:paths orientation:o];
}
+ (NSString *)type:(NSString *)text {
  id p = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTextInput];
  [p typeText:text atOffset:0 typingSpeed:12 shouldRedact:NO];
  return [self send:@[p] orientation:1];
}
@end
