// A Mac may have a real desktop installation or a migrated app environment.
// Neither should start a desktop process during an ordinary test run.
const blenderVariable = process.platform === 'darwin' ? 'CAPTURE_TEST_BLENDER' : 'BLENDER';
export const blender = process.env[blenderVariable];
export const blenderNeeded = 'Set ' + blenderVariable + ' to an absolute Blender 5.0.1 executable for the legacy integration tests';
