import { bundleProtocol } from '../build-shared.mjs';

await bundleProtocol('packages/bridges/protocol.js', 'protocol.js',
    /^(?:src\/shared\/|packages\/(?:core|bridges)\/)/);
