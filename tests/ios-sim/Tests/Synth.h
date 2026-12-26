// XCTest's own event types (private). Used directly because the public tap() waits for the
// app to be idle, and Safari is not while iOS asks about the clipboard: a minute per tap.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
@interface Synth : NSObject
/// fingers: one array per finger of [x, y, seconds] points, the last one is where it lifts.
+ (NSString *)touch:(NSArray<NSArray<NSArray<NSNumber *> *> *> *)fingers orientation:(NSInteger)orientation;
+ (NSString *)type:(NSString *)text;
@end
