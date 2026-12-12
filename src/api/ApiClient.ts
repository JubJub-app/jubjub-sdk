import type {
  ContentInfo,
  SearchParams,
  SearchResponse,
  SegmentResponse,
  StreamingSessionResult,
} from '../types';
import { parseFundingError } from '../fundingErrors';
import { parseCardNotAccepted, parseContentNotPlayable, parseHourlyLimit, parseSessionCapped } from '../streamingErrors';
import { fetchCards, type CardsResponse } from '../core/Card';
import { publicProfileFrom, redactEmails, stripInternalIdentity } from '../privacy';

/**
 * A JubJub backend call that did not succeed: a non-2xx status, or a 2xx body
 * missing what the SDK needs. Distinct from wallet errors on purpose: the
 * gate says "Payment service unavailable" for THIS and for nothing else.
 */
export class ApiHttpError extends Error {
  readonly name = 'ApiHttpError';
  readonly status: number;
  readonly body: string;
  readonly call: string;

  constructor(call: string, status: number, body = '') {
    super(`${call} failed: ${status}${body ? ' ' + body.slice(0, 200) : ''}`);
    Object.setPrototypeOf(this, ApiHttpError.prototype);
    this.call = call;
    this.status = status;
    this.body = body;
  }
}

export function isApiHttpError(err: unknown): err is ApiHttpError {
  return err instanceof ApiHttpError;
}

export class ApiClient {
  private apiUrl: string;
  private sessionToken: string | null = null;

  constructor(apiUrl: string) {
    this.apiUrl = apiUrl.replace(/\/+$/, '');
  }

  setSessionToken(token: string): void {
    this.sessionToken = token;
  }

  /** Drop the held token (expired or revoked) so the next open signs afresh. */
  clearSessionToken(): void {
    this.sessionToken = null;
  }

  /** 2.6.0: whether the last getPlaybackInfo call carried a viewer token. */
  lastPlaybackInfoSignedIn = false;

  /** True once a viewer/session token is held — the signature step can be skipped. */
  hasSessionToken(): boolean {
    return !!this.sessionToken;
  }

  // -- Platform registration (platform key auth) --

  async registerContent(
    platformKey: string,
    info: {
      creator: string;
      title: string;
      mediaUrl: string;
      description?: string;
      pricePerMinute?: number;
      platformName?: string;
      platformVideoId?: string;
      platformVideoUrl?: string;
    },
  ): Promise<{ content_id: string; [key: string]: unknown }> {
    const isWallet = /^0x[0-9a-fA-F]{40}$/.test(info.creator);
    const body: Record<string, unknown> = {
      title: info.title,
      media_url: info.mediaUrl,
    };
    if (isWallet) {
      body.creator_wallet = info.creator;
    } else {
      body.creator_email = info.creator;
    }
    if (info.description) body.description = info.description;
    if (info.pricePerMinute != null) body.price_per_minute = info.pricePerMinute;
    if (info.platformName) body.platform_name = info.platformName;
    if (info.platformVideoId) body.platform_video_id = info.platformVideoId;
    if (info.platformVideoUrl) body.platform_video_url = info.platformVideoUrl;

    const res = await fetch(`${this.apiUrl}/v2/platform/register-content`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-JubJub-Platform-Key': platformKey,
      },
      body: JSON.stringify(body),
    });

    if (res.status === 409) {
      // Duplicate — extract the existing ID from the error detail.
      // Backend says: "Content with this media hash already registered (media_id=cnt_xxx)"
      // or may use "content_id=cnt_xxx". Match either.
      const err = await res.json().catch(() => ({}));
      const detail: string = err.detail || '';
      const match = detail.match(/(?:content_id|media_id)[=:]?\s*(cnt_[a-zA-Z0-9_]+)/);
      if (match) {
        return { content_id: match[1], duplicate: true };
      }
      // If we can't parse the ID, still don't throw — the content exists,
      // we just can't extract its ID. Fall through to the error below.
      // The body may echo the creator email the page registered with; this
      // message reaches the console and the host's payment:required event.
      throw new Error(
        `Content already registered but ID could not be parsed: ${redactEmails(detail)}`,
      );
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Register content failed: ${res.status} ${redactEmails(text)}`);
    }

    return res.json();
  }

  // -- Public endpoints (no auth) --

  /**
   * 2.6.0: sends the viewer token when one is held, so the playback grant
   * that comes back is issued to this viewer. Without a token the call is
   * exactly as before (no headers).
   */
  async getPlaybackInfo(contentId: string): Promise<ContentInfo> {
    const url = `${this.apiUrl}/v2/public/contents/${contentId}/playback-info`;
    this.lastPlaybackInfoSignedIn = !!this.sessionToken;
    const res = this.sessionToken
      ? await fetch(url, { headers: { Authorization: `Bearer ${this.sessionToken}` } })
      : await fetch(url);
    if (!res.ok) {
      throw new Error(`Playback info failed: ${res.status}`);
    }
    return toContentInfo(await res.json());
  }

  /**
   * Mint a viewer session token, proving control of `walletAddress` first.
   *
   * K1-1(d): without proof, anyone can mint a token for someone else's wallet
   * and stream against their standing USDC allowance. The proof reuses the
   * backend's deployed SIWE flow — GET /v2/auth/wallet-nonce issues a
   * single-use nonce + canonical message, the viewer signs it, and
   * viewer-session verifies before minting.
   *
   * @param signMessage Signer from the connected wallet. REQUIRED: there is
   *   deliberately no unproven fallback — the server rejects that path once
   *   VIEWER_SESSION_REQUIRE_PROOF is on, and a silent fallback would keep
   *   the hole open indefinitely.
   * @param opts.proof A sign-in the wallet already made in the connect
   *   prompt (wallet_connect + signInWithEthereum, 2.5.0): posted as is, no
   *   second prompt. Absent: the server-built message is signed, as before.
   * @param opts.devicePublicKey The public half of this site's device key:
   *   the backend then remembers the sign-in on this site for 30 days and
   *   answers remembered_session_id (see rememberedSignIn.ts).
   */
  async createViewerSession(
    contentId: string,
    walletAddress: string,
    signMessage: (message: string) => Promise<string>,
    opts: {
      proof?: { message: string; signature: string; nonce: string } | null;
      devicePublicKey?: { kty: string; crv: string; x: string; y: string } | null;
    } = {},
  ): Promise<{
    sessionToken: string;
    profileId: string;
    remembered_session_id?: string | null;
    remembered_until?: string | null;
  }> {
    if (opts.proof) {
      return this._postViewerSession({
        content_id: contentId,
        wallet_address: walletAddress,
        signature: opts.proof.signature,
        nonce: opts.proof.nonce,
        siwe_message: opts.proof.message,
        ...(opts.devicePublicKey ? { device_public_key: opts.devicePublicKey } : {}),
      });
    }
    const nonceRes = await fetch(
      `${this.apiUrl}/v2/auth/wallet-nonce?address=${encodeURIComponent(
        walletAddress.toLowerCase(),
      )}`,
    );
    if (!nonceRes.ok) {
      throw new ApiHttpError('Wallet nonce', nonceRes.status, await nonceRes.text().catch(() => ''));
    }
    const { nonce, message_to_sign: message } = await nonceRes.json();
    if (!nonce || !message) {
      throw new ApiHttpError('Wallet nonce', nonceRes.status, 'response was incomplete');
    }

    // Sign the message EXACTLY as issued — the backend recovers the signer
    // from this string, so any reformatting breaks verification.
    const signature = await signMessage(message);

    return this._postViewerSession({
      content_id: contentId,
      wallet_address: walletAddress,
      signature,
      nonce,
      ...(opts.devicePublicKey ? { device_public_key: opts.devicePublicKey } : {}),
    });
  }

  private async _postViewerSession(body: Record<string, unknown>): Promise<{
    sessionToken: string;
    profileId: string;
    remembered_session_id?: string | null;
    remembered_until?: string | null;
  }> {
    const res = await fetch(`${this.apiUrl}/v2/public/viewer-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new ApiHttpError('Viewer session', res.status, await res.text().catch(() => ''));
    }
    const data = await res.json();
    this.sessionToken = data.session_token;
    return {
      sessionToken: data.session_token,
      profileId: data.profile_id,
      remembered_session_id: data.remembered_session_id ?? null,
      remembered_until: data.remembered_until ?? null,
    };
  }

  // -- Catalogue discovery (platform key auth) --

  /**
   * Search JubJub's discoverable catalogue. Free — search is the discovery
   * funnel; only per-piece unlocks are priced.
   *
   * Auth is the platform key. The backend FORCES the projected public
   * corpus for platform-key principals regardless of any scope value, so
   * this can only ever see what creators have left discoverable, with
   * owner identifiers stripped server-side. Pass a response's next_cursor
   * back as `cursor` to continue; null means the corpus is exhausted.
   */
  async search(
    platformKey: string,
    params: SearchParams = {},
  ): Promise<SearchResponse> {
    const q = new URLSearchParams({ scope: 'discoverable' });
    const wire: Record<string, string | number | boolean | null | undefined> = {
      topic: params.topic,
      domain: params.domain,
      sub_domain: params.subDomain,
      content_type: params.contentType,
      pacing: params.pacing,
      movement_intensity: params.movementIntensity,
      face_present: params.facePresent,
      music_present: params.musicPresent,
      speech_present: params.speechPresent,
      on_screen_text: params.onScreenText,
      limit: params.limit,
      cursor: params.cursor,
      include_unanalysed: params.includeUnanalysed,
    };
    for (const [k, v] of Object.entries(wire)) {
      if (v !== undefined && v !== null) q.set(k, String(v));
    }

    const res = await fetch(`${this.apiUrl}/v2/media/search?${q.toString()}`, {
      headers: { 'X-JubJub-Platform-Key': platformKey },
    });
    if (!res.ok) {
      throw new Error(`JubJub search failed (${res.status})`);
    }
    const data = (await res.json()) as SearchResponse;
    // The server strips owner identifiers; scrub again so an older backend (or
    // a field added later) can never hand a creator's profile id or email to
    // the host page through a card's open index signature.
    return {
      ...data,
      results: Array.isArray(data?.results)
        ? data.results.map((c) => stripInternalIdentity(c))
        : [],
    };
  }

  // -- Authenticated endpoints (jj_ Bearer token) --

  private authHeaders(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.sessionToken) {
      h['Authorization'] = `Bearer ${this.sessionToken}`;
    }
    return h;
  }

  /**
   * @param playbackGrant Opaque `jjg_` grant from getPlaybackInfo. Omitted
   *   when absent (older backend) — the server is in accept-not-require
   *   mode, so a missing grant must not fail the call.
   */
  async createStreamingSession(
    contentId: string,
    walletAddress: string,
    playbackGrant?: string | null,
    /**
     * 2.4.0: open a card session against this card. Omitted (null or
     * undefined) the body is exactly what it was before cards.
     */
    cardTokenId?: number | null,
  ): Promise<StreamingSessionResult> {
    const res = await fetch(`${this.apiUrl}/v2/streaming/sessions`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({
        // content_id stays: the backend ignores it when a grant is present,
        // and keeping it makes this change additive for older backends.
        content_id: contentId,
        viewer_wallet: walletAddress,
        viewer_type: 'human',
        ...(playbackGrant ? { playback_grant: playbackGrant } : {}),
        ...(cardTokenId != null ? { card_token_id: cardTokenId } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // 402 (allowance/balance below the minimum) and 503 (chain unreadable)
      // arrive typed so the SDK and host can say what to do about them.
      // 409 content_not_sellable (no live ownership contract yet, or hosted
      // elsewhere) is about the piece, not the service: typed so the gate
      // can say so instead of "Payment service unavailable".
      // 409 card_not_accepted (2.4.0) is read before content_not_sellable:
      // the piece's catalogue does not take cards, so the SDK falls back to
      // the approve flow rather than gating.
      throw (
        parseFundingError(res.status, text) ??
        parseCardNotAccepted(res.status, text) ??
        parseContentNotPlayable(res.status, text) ??
        parseHourlyLimit(res.status, text) ??
        new ApiHttpError('Create session', res.status, text)
      );
    }
    const data = await res.json();
    const result: StreamingSessionResult = {
      sessionId: data.session_id,
      onChainSessionId: data.on_chain_session_id,
    };
    if (typeof data?.rail === 'string') result.rail = data.rail;
    if (data?.card_token_id != null && Number.isFinite(Number(data.card_token_id))) {
      result.cardTokenId = Number(data.card_token_id);
    }
    if (data?.card_balance_micro != null && Number.isFinite(Number(data.card_balance_micro))) {
      result.cardBalanceMicro = Number(data.card_balance_micro);
    }
    return result;
  }

  /**
   * 2.4.0: the cards `holder` holds, read live by the backend
   * (GET /v2/public/cards?holder=). The platform key names the site, so the
   * mint link carries that site's referral.
   */
  async getCards(holder: string, platformKey?: string | null): Promise<CardsResponse> {
    return fetchCards(this.apiUrl, holder, platformKey);
  }

  /**
   * Tier 2 only: after payment is secured, resolve a short-lived,
   * session-scoped signed playback URL. Authenticated with the streaming
   * session token (jj_ Bearer) — the backend gates issuance on the live paid
   * session. Returns the signed URL to set as the <video> source plus the TTL
   * the backend stamped on it, so the SDK can re-resolve a fresh URL BEFORE
   * this one expires (the short-TTL re-resolve loop in PlaybackUrlRefresher).
   *
   * Throws (incl. 403/404) whenever the session is no longer active — callers
   * MUST treat that as fail-closed and never fall back to a durable URL.
   */
  async getSessionPlaybackUrl(
    sessionId: string,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const res = await fetch(
      `${this.apiUrl}/v2/streaming/sessions/${sessionId}/playback-url`,
      { method: 'POST', headers: this.authHeaders() },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Same 402/503 shapes as session create: the viewer's allowance or
      // balance can drop below the minimum mid-session. A 409 session_capped
      // means this session did its $2.00 and a new one must be opened (the
      // SDK rolls over quietly); it is typed so it is never gated as an
      // outage.
      throw (
        parseFundingError(res.status, text) ??
        parseSessionCapped(res.status, text) ??
        new Error(`Playback URL failed: ${res.status} ${text}`)
      );
    }
    const data = await res.json();
    return {
      url: data.url,
      // Backend default is 120s; fall back to it if the field is ever absent.
      expiresInSeconds: Number(data.expires_in_seconds) || 120,
    };
  }

  /**
   * Record one six-second segment against a session and return what the
   * backend said about it (SegmentResponse). Before 2.2.0 the body was not
   * read; now `status` and `end_reason` decide whether metering continues
   * (sessionLifecycle.segmentOutcome): a session that reached its $2.00 cap
   * answers 200 with status "closed" and end_reason "cap_reached", and the
   * SDK rolls over to a new one. Returns null when the call failed or the
   * body could not be read; the caller keeps metering and the next segment
   * settles it.
   */
  async recordSegment(sessionId: string): Promise<SegmentResponse | null> {
    const res = await fetch(
      `${this.apiUrl}/v2/streaming/sessions/${sessionId}/segment`,
      { method: 'POST', headers: this.authHeaders() },
    );
    if (!res.ok) {
      console.error('[JubJub] segment failed:', res.status);
      return null;
    }
    const data = await res.json().catch(() => null);
    return toSegmentResponse(sessionId, data);
  }

  async closeSession(
    sessionId: string,
    playbackSeconds: number,
  ): Promise<void> {
    const res = await fetch(
      `${this.apiUrl}/v2/streaming/sessions/${sessionId}/close`,
      {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify({ playback_seconds: playbackSeconds }),
      },
    );
    if (!res.ok) {
      console.error('[JubJub] close failed:', res.status);
    }
  }

  beaconClose(
    sessionId: string,
    walletAddress: string,
    playbackSeconds: number,
  ): void {
    const payload = JSON.stringify({
      viewer_wallet: walletAddress,
      playback_seconds: playbackSeconds,
    });
    // text/plain, NOT application/json. A JSON Blob is not a CORS-simple
    // content type, so the browser must preflight it — and during page unload
    // the document is being discarded, so the OPTIONS goes out and the POST
    // that should follow is dropped. Measured against production: one OPTIONS
    // 204, no POST, ever; the session then stayed open until the ten-minute
    // idle sweep closed it, holding the viewer's pull authority the whole time.
    // text/plain is preflight-free and actually delivers. The body is still
    // JSON — the backend parses the bytes and ignores the declared type, and
    // accepts the old application/json form too so a vendored bundle keeps
    // working.
    const blob = new Blob([payload], { type: 'text/plain' });
    navigator.sendBeacon(
      `${this.apiUrl}/v2/streaming/sessions/${sessionId}/beacon-close`,
      blob,
    );
  }
}

/**
 * A segment body as the SDK reads it. Missing fields take their neutral
 * value: no status reads as "active" (an older backend accepted the segment
 * with 200 and said nothing more), no end_reason is null. Never throws.
 */
export function toSegmentResponse(sessionId: string, raw: unknown): SegmentResponse {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    session_id: typeof r.session_id === 'string' ? r.session_id : sessionId,
    segment_count: Number(r.segment_count) || 0,
    amount_settled: Number(r.amount_settled) || 0,
    status: typeof r.status === 'string' ? r.status : 'active',
    end_reason: typeof r.end_reason === 'string' ? r.end_reason : null,
  };
}

/**
 * Playback info as the SDK exposes it (content:loaded, getContentInfo()).
 * An explicit whitelist, not the raw body: whatever else the backend returns
 * -- including, on an older backend, the creator's profile_id or email --
 * never reaches the host page. The creator is carried only as a public
 * profile (display name, avatar, handle, member_ref).
 */
export function toContentInfo(raw: any): ContentInfo {
  const r = raw && typeof raw === 'object' ? raw : {};
  const info: ContentInfo = {
    content_id: r.content_id,
    title: typeof r.title === 'string' ? r.title : null,
    price_per_minute_usdc: r.price_per_minute_usdc,
    content_contract: r.content_contract ?? null,
    payment_router: r.payment_router,
    usdc_address: r.usdc_address,
    chain_id: r.chain_id,
  };
  if ('playback_grant' in r) info.playback_grant = r.playback_grant ?? null;
  if (typeof r.chain_name === 'string') info.chain_name = r.chain_name;
  if ('gated' in r) info.gated = r.gated === true;
  // Card fields (2.4.0): only when sent, so an older payload reads as before.
  if ('card_contract' in r) info.card_contract = typeof r.card_contract === 'string' ? r.card_contract : null;
  if ('card_accepted' in r) info.card_accepted = r.card_accepted === true;
  if ('card_min_mint_usdc' in r) {
    const n = Number(r.card_min_mint_usdc);
    info.card_min_mint_usdc = r.card_min_mint_usdc != null && Number.isFinite(n) ? n : null;
  }
  if ('card_page_url' in r) info.card_page_url = typeof r.card_page_url === 'string' ? r.card_page_url : null;
  if (r.one_minute_micro != null && Number.isFinite(Number(r.one_minute_micro))) {
    info.one_minute_micro = Number(r.one_minute_micro);
  }
  const creator = publicProfileFrom(r, 'creator');
  if (creator) info.creator = creator;
  return info;
}
