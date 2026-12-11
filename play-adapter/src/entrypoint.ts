import { WorkerEntrypoint } from "cloudflare:workers";
import { createPlayAdapterService } from "./index";
import type {
  PlayAdapterEnv,
  PlayApiProxyRpcInput,
  PlayBindingInput,
  PlayDiscoveryInput,
  PromotionRpcInput,
  SendForReviewRpcInput,
  StatsListRpcInput,
  StatsReadRpcInput,
  StoreListingPushRpcInput,
  StoreListingReadRpcInput,
  TrackMaximumRpcInput,
  SetRolloutStateRpcInput,
  UpdateReleaseNotesRpcInput,
  UploadDeobfuscationRpcInput,
} from "./types";

export default class GooglePlayAdapter extends WorkerEntrypoint<PlayAdapterEnv> {
  private readonly service = createPlayAdapterService();

  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  }

  listTracks(input: PlayDiscoveryInput) {
    return this.service.listTracks(input, this.env);
  }

  verifyBinding(input: PlayBindingInput) {
    return this.service.verifyBinding(input, this.env);
  }

  listReleaseStates(input: TrackMaximumRpcInput) {
    return this.service.listReleaseStates(input, this.env);
  }

  readTrackContents(input: TrackMaximumRpcInput) {
    return this.service.readTrackContents(input, this.env);
  }

  readStoreListings(input: StoreListingReadRpcInput) {
    return this.service.readStoreListings(input, this.env);
  }

  pushStoreListings(input: StoreListingPushRpcInput) {
    return this.service.pushStoreListings(input, this.env);
  }

  applySubscriptionProduct(input: PlayDiscoveryInput & { product: unknown; mode: "dry_run" | "commit"; regionsVersion: string }) {
    return this.service.applySubscriptionProduct(input, this.env);
  }

  sendForReview(input: SendForReviewRpcInput) {
    return this.service.sendForReview(input, this.env);
  }

  updateReleaseNotes(input: UpdateReleaseNotesRpcInput) {
    return this.service.updateReleaseNotes(input, this.env);
  }

  setRolloutState(input: SetRolloutStateRpcInput) {
    return this.service.setRolloutState(input, this.env);
  }

  uploadDeobfuscation(
    input: UploadDeobfuscationRpcInput,
    mappingBody?: ReadableStream<Uint8Array> | null,
    symbolsBody?: ReadableStream<Uint8Array> | null,
  ) {
    return this.service.uploadDeobfuscation(input, this.env, mappingBody ?? null, symbolsBody ?? null);
  }

  readTrackMaximum(input: TrackMaximumRpcInput) {
    return this.service.readTrackMaximum(input, this.env);
  }

  promote(
    input: PromotionRpcInput,
    body: ReadableStream<Uint8Array>,
    symbolsBody: ReadableStream<Uint8Array> | null,
    mappingBody?: ReadableStream<Uint8Array> | null,
  ) {
    return this.service.promote(input, body, symbolsBody ?? null, this.env, mappingBody ?? null);
  }

  promoteWithPriorMapping(
    input: PromotionRpcInput,
    symbolsBody: ReadableStream<Uint8Array> | null,
  ) {
    return this.service.promoteWithPriorMapping(input, symbolsBody ?? null, this.env);
  }

  listStatsObjects(input: StatsListRpcInput) {
    return this.service.listStatsObjects(input);
  }

  readStatsObject(input: StatsReadRpcInput) {
    return this.service.readStatsObject(input);
  }

  callPlayApi(input: PlayApiProxyRpcInput) {
    return this.service.callPlayApi(input, this.env);
  }
}
