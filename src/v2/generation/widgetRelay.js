import { branchKey } from '../runtime/revisions.js';

const writes = new Set(['state.propose', 'setVar', 'patchVars']);

// Keep the bridge's source and capability checks. A generation refresh grants
// a revision handoff only to sessions that received that generation's push.
export function createWidgetRevisionRelay({ runtime, writer }) {
    const mounted = new Map();
    let handoff;

    function acceptedRevision(identity) {
        try {
            const head = writer.readLedger(runtime, identity);
            const revision = runtime.revision(identity);
            if (head?.branchRevision === revision && branchKey(head.target) === branchKey(identity)) return revision;
        } catch { /* An unavailable or deleted branch cannot refresh a frame. */ }
        return undefined;
    }

    function track(mount, route) {
        route.sessionId = mount.sessionId;
        mounted.set(mount.token, route);
    }

    function transport(route, deliver) {
        if (typeof deliver !== 'function') return deliver;
        return message => {
            if (message.event === 'state') {
                const expected = acceptedRevision(route.identity);
                if (expected !== undefined && message.revision === expected && expected > message.branchRevision) {
                    route.refresh = expected;
                    deliver(Object.freeze({ ...message, branchRevision: expected }));
                    return;
                }
            }
            deliver(message);
        };
    }

    function prune(bridge) {
        for (const [nonce, route] of mounted) if (!bridge.getSession(route.sessionId)) mounted.delete(nonce);
    }

    function handle(bridge, envelope, context) {
        const previous = handoff;
        handoff = undefined;
        try {
            const route = mounted.get(envelope?.token);
            const session = route && bridge.getSession(route.sessionId);
            const requested = envelope?.payload?.branchRevision ?? envelope?.payload?.expectedRevision;
            if (writes.has(envelope?.method) && session && route.refresh !== undefined &&
                session.branchRevision < route.refresh && requested === route.refresh &&
                acceptedRevision(route.identity) === requested) {
                handoff = { identity: branchKey(route.identity), from: session.branchRevision, to: requested };
                return bridge.handleRpc({ ...envelope, payload: { ...envelope.payload,
                    branchRevision: session.branchRevision } }, context);
            }
            return bridge.handleRpc(envelope, context);
        } finally { handoff = previous; }
    }

    return {
        track, transport, prune, handle,
        routeFor: sessionId => [...mounted.values()].find(route => route.sessionId === sessionId),
        currentRevision(identity) {
            return handoff?.identity === branchKey(identity) ? handoff.from : runtime.revision(identity);
        },
        propose(propose, proposal) {
            if (handoff?.identity === branchKey(proposal.identity) && proposal.expectedRevision === handoff.from) {
                return propose({ ...proposal, expectedRevision: handoff.to });
            }
            return propose(proposal);
        },
    };
}
