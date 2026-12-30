import { bundleProtocol } from '../build-shared.mjs';

await bundleProtocol('packages/core/index.js', 'index.js', /^(?:src\/shared|packages\/core)\//);
