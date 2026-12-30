import { bundleProtocol } from '../build-shared.mjs';

await bundleProtocol('packages/mcp/protocol.js', 'protocol.js',
    /^(?:src\/shared\/|packages\/(?:core|mcp)\/|web-lens\/(?:query|lookup)\.js$)/);
