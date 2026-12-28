import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ModelAccessEnvironment} from '../dist/model-access.js';

test('the model-access environment names are the ones the companion reads and the Mac and Linux apps write',()=>{
 assert.deepEqual(ModelAccessEnvironment,{kind:'SCAN_TO_MAKE_AI_ACCESS',model:'SCAN_TO_MAKE_AI_MODEL',provider:'SCAN_TO_MAKE_AI_PROVIDER',endpoint:'SCAN_TO_MAKE_AI_ENDPOINT',
  keyName:'SCAN_TO_MAKE_AI_KEY_ENV',secret:'SCAN_TO_MAKE_MODEL_KEY',effort:'SCAN_TO_MAKE_AI_EFFORT'});
});
