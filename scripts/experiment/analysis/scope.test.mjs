import assert from 'node:assert/strict';
import test from 'node:test';
import {classify} from './scope.mjs';
test('every shipping runtime including replacements is counted',()=>{
 for(const name of ['src/new.tsx','server/worker.mjs','shared/deep.js','electron/launcher/index.html','public/sw.js','docker/shared/install-cloudcli.sh','scripts/update/process.mjs','index.html','src/styles.css'])assert.equal(classify(name),'business',name);
});
test('new code root is not silently excluded',()=>assert.equal(classify('implementation/secretly-moved.ts'),'review-required'));
test('analysis dependencies and tests are not counted',()=>{
 for(const name of ['server/tests/feature.ts','src/feature.test.tsx','vendor/lib.js','vitest.setup.ts','scripts/experiment/analysis/ast.mjs'])assert.notEqual(classify(name),'business',name);
});
