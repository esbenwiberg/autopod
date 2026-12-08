import {
  AutopodError,
  type InputBundleRef,
  inputPathSchema,
  REFERENCE_PREVIEW_VIEWPORTS,
  type ReferencePreviewPreset,
  referencePreviewPresetSchema,
} from '@autopod/shared';
import type { InputBundleStore } from './input-bundle-store.js';
import {
  type ReferencePreview,
  type ReferenceRenderer,
  referenceViewUnavailable,
} from './reference-renderer.js';

export async function referenceRenderingCapabilities(service?: ReferencePreviewService) {
  const presets = (await service?.supportedPresets()) ?? [];
  return {
    configured: !!service,
    available: presets.includes('desktop'),
    viewport: REFERENCE_PREVIEW_VIEWPORTS.desktop,
    network: 'none',
    presets: Object.fromEntries(
      presets.map((preset) => [preset, REFERENCE_PREVIEW_VIEWPORTS[preset]]),
    ),
  };
}

export class ReferencePreviewService {
  private readonly pending = new Map<string, Promise<ReferencePreview>>();
  constructor(
    private readonly store: InputBundleStore,
    private readonly renderer: ReferenceRenderer,
  ) {}
  async supportedPresets(): Promise<readonly ReferencePreviewPreset[]> {
    if (this.renderer.supportedPresets) return this.renderer.supportedPresets();
    return this.renderer.available && !(await this.renderer.available()) ? [] : ['desktop'];
  }
  async render(
    id: string,
    owner: string,
    rawPath: string,
    rawPreset: ReferencePreviewPreset = 'desktop',
  ): Promise<ReferencePreview> {
    const entrypoint = inputPathSchema.parse(rawPath);
    const preset = referencePreviewPresetSchema.parse(rawPreset);
    const { status: _, ...ref } = this.store.get(id, owner);
    this.store.assert(ref, owner);
    if (ref.files.find((file) => file.path === entrypoint)?.mediaType !== 'text/html')
      throw new AutopodError(
        'Select an HTML file in this admitted bundle',
        'REFERENCE_RENDER_INPUT',
        400,
      );
    const key = JSON.stringify([ref.id, entrypoint, preset]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const capture = async () => {
      if (preset === 'narrow' && !(await this.supportedPresets()).includes(preset))
        throw referenceViewUnavailable(preset);
      const originals = ref.files.map((_file, index) => this.store.read(ref.id, owner, index));
      const cached = this.store.preview(ref, owner, entrypoint, undefined, preset);
      if (cached) return cached;
      const preview = await this.renderer.render(ref, entrypoint, originals, preset);
      return this.store.savePreview(ref, owner, preview, entrypoint, this.renderer.image, preset);
    };
    const work = capture().finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }
  async renderAdmitted(
    ref: InputBundleRef,
    owner: string,
    path: string,
    preset?: ReferencePreviewPreset,
  ): Promise<ReferencePreview> {
    this.store.assert(ref, owner);
    return this.render(ref.id, owner, path, preset);
  }
  async forReview(
    ref: InputBundleRef,
    owner: string,
    signal?: AbortSignal,
  ): Promise<ReferencePreview[]> {
    signal?.throwIfAborted();
    this.store.assert(ref, owner);
    const html = ref.files.filter((file) => file.mediaType === 'text/html');
    if (html.length > 4)
      throw new AutopodError(
        'Reference review renders at most 4 HTML files per bundle',
        'REFERENCE_RENDER_LIMIT',
        400,
      );
    const previews: ReferencePreview[] = [];
    // Sequential per bundle; global renderer concurrency is separately bounded.
    for (const file of html) {
      signal?.throwIfAborted();
      previews.push(await this.render(ref.id, owner, file.path));
    }
    signal?.throwIfAborted();
    return previews;
  }
}
