import { mountBrowse } from './browse.js';
import { markReady } from '../shared/smoke-anchors.js';

mountBrowse().then(() => markReady('library'));
