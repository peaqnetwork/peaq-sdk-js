import { ApiPromise } from '@polkadot/api';
import { BN } from '@polkadot/util';
import { Base } from '../../src/modules/base.js';
import { ChainType } from '../../src/types/common.js';

// Nonce state is static on Base after the fix; reset between tests when
// present (absent on unfixed upstream code, where stores were per-instance).
beforeEach(() => {
    (Base as any)._nonceStore?.clear?.();
    (Base as any)._nonceInflight?.clear?.();
});

// Minimal concrete Base for exercising the protected nonce path.
class NonceProbe extends Base {
    constructor(api: ApiPromise) {
        super(api, { chainType: ChainType.SUBSTRATE } as any);
    }
    public async nonce(address: string): Promise<BN> {
        return this._getNonce(address);
    }
}

const ADDR = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

// Base guards with `this.api instanceof ApiPromise`. Prototype-tagging the
// stub keeps the test light (no full polkadot type registry) while passing
// the instanceof slice the nonce path actually depends on.
// accountNextIndex resolves to a codec with toBn(), mirroring real behavior.
function asCodec(value: BN): { toBn: () => BN } {
    return { toBn: () => value };
}

function mockApi(nextIndexImpl: () => Promise<BN>): ApiPromise {
    const mock: Record<string, unknown> = {
        rpc: {
            system: {
                accountNextIndex: async (address: string) => asCodec(await nextIndexImpl()),
            },
        },
    };
    Object.setPrototypeOf(mock, ApiPromise.prototype);
    return mock as unknown as ApiPromise;
}

describe('Base._getNonce semantics', () => {
    it('distinct nonce per concurrent caller within one Base instance', async () => {
        const api = mockApi(async () => {
            await new Promise((r) => setTimeout(r, 25));
            return new BN(7);
        });
        const probe = new NonceProbe(api);

        const results = await Promise.all([
            probe.nonce(ADDR),
            probe.nonce(ADDR),
            probe.nonce(ADDR),
        ]);

        const seen = new Set(results.map((n) => n.toString()));
        expect(seen.size).toBe(results.length);
        results.forEach((n) => expect(n.gten(7)).toBe(true));
    });

    it('monotonic for sequential callers in one instance', async () => {
        let chainNonce = new BN(10);
        const api = mockApi(async () => {
            await new Promise((r) => setTimeout(r, 5));
            return chainNonce;
        });
        const probe = new NonceProbe(api);

        const first = await probe.nonce(ADDR);
        chainNonce = first.addn(1);
        const second = await probe.nonce(ADDR);

        expect(second.gt(first)).toBe(true);
    });

    // Documents the shared-metadata nonce-store gap: Main wires Did, Storage,
    // and Streamr with ONE metadata object, but each Base subclass keeps its
    // own _nonceStore. Two modules submitting concurrently for the same
    // account both read accountNextIndex = 7 and allocate nonce 7 twice.
    // See src/modules/main.ts (one metadata, three module instances).
    it('PROBLEM: sibling modules allocate overlapping nonces (shared addr, separate stores)', async () => {
        const api = mockApi(async () => {
            await new Promise((r) => setTimeout(r, 20));
            return new BN(7);
        });
        const didLike = new NonceProbe(api);
        const storageLike = new NonceProbe(api);

        const [a, b] = await Promise.all([didLike.nonce(ADDR), storageLike.nonce(ADDR)]);

        // Current behavior: both get 7. Desired: distinct.
        expect(a.toString()).not.toBe(b.toString());
    });

    // A failed tx leaves a temporary gap that self-heals on the next chain
    // read once nothing is in flight: accountNextIndex has not moved, but the
    // store resyncs because... (see src docblock) - here we assert the
    // practical safety property: the retried allocation never collides with
    // a nonce that may still broadcast, and the gap does not compound.
    it('FAILED-SEND: gap does not compound across re-synced chain reads', async () => {
        const api = mockApi(async () => new BN(7));
        const probe = new NonceProbe(api);

        const first = await probe.nonce(ADDR); // 7; tx A fails to sign
        const second = await probe.nonce(ADDR); // 8 (safe: tx A state unknown)

        expect(first.toString()).toBe('7');
        expect(second.toString()).toBe('8');
    });
});
