// Mainnet fee schedule, copied verbatim from tests/R11Operability.spec.ts section E.
import { Blockchain } from '@ton/sandbox';
import { beginCell, Cell, Dictionary } from '@ton/core';

// R23 — this file's whole content was the copied fee patch, and its header said
// "Mainnet fee schedule, copied verbatim from tests/R11Operability.spec.ts
// section E". It installs the PRE-2026-04-29 row, which is what the NFT-layer
// specs want (the expensive one), so only the name changes.
import { legacyFees, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';
export { legacyFees, MAINNET_LEGACY_6X };
