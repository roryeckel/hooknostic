// The part of cross-spawn's internal module that runProcess uses. cross-spawn
// ships no types for it; scripts/inline-vendored.mjs checks the behaviour.
declare module "cross-spawn/lib/util/escape.js" {
  const escape: {
    command(command: string): string;
    argument(argument: string): string;
    batchCommand(command: string): string;
    batchArgument(argument: string): string;
  };
  export default escape;
}
