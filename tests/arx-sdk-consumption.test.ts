import { describe, expect, it } from 'vitest';

import {
  PINNED_HERMES_TAG,
  checkHermesVersionCompatibility,
  resolveBlueprintBoardMap,
} from '@arx/core';
import { createRelayMiddleware, validateTargetUrl } from '@arx/relay/relay';
import { ARX_THEME_PACKS } from '@arx/ui';

describe('Arx Platform SDK Downstream Consumption (@arx/* v0.1.0)', () => {
  it('consumes @arx/core v1.0.6 wire contract compatibility and blueprint resolver', () => {
    expect(PINNED_HERMES_TAG).toBe('v1.0.6');
    expect(checkHermesVersionCompatibility('1.0.6').compatible).toBe(true);
    expect(checkHermesVersionCompatibility('1.0.4').compatible).toBe(false);
    expect(typeof resolveBlueprintBoardMap).toBe('function');
  });

  it('consumes @arx/ui theme packs and @arx/relay target validator', () => {
    expect(ARX_THEME_PACKS['muse-warm']).toBeDefined();
    expect(ARX_THEME_PACKS['arx-industrial']).toBeDefined();
    expect(typeof createRelayMiddleware).toBe('function');
    expect(() => validateTargetUrl('http://169.254.169.254/latest/meta-data')).toThrow();
  });
});
