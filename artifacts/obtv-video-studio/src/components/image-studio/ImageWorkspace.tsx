import { useCallback, useState } from "react";
import { GenerationPanel } from "./GenerationPanel";
import { ImageGallery } from "./ImageGallery";
import { ActiveImagePreview } from "./ActiveImagePreview";
import { ImageAsset, ImageJob, useGetJobs } from "@/hooks/image-studio";
import { UploadImageDialog, UploadIntent } from "./UploadImageDialog";

export type WorkspaceMode = "generate" | "edit" | "inpaint" | "outpaint" | "upscale" | "remove-background";

type WorkspaceView = "studio" | "assets" | "jobs";

export function ImageWorkspace() {
  const [view, setView] = useState<WorkspaceView>("studio");
  const { data: jobsData } = useGetJobs();
  const jobsRunning = (jobsData?.jobs || []).some((job) => job.status === "QUEUED" || job.status === "RUNNING");
  const [activeAsset, setActiveAsset] = useState<ImageAsset | null>(null);
  const [mode, setMode] = useState<WorkspaceMode>("generate");
  const [maskAssetId, setMaskAssetId] = useState<string | undefined>();
  const [preparedOutpaintAsset, setPreparedOutpaintAsset] = useState<ImageAsset>();
  const [referenceAssets, setReferenceAssets] = useState<ImageAsset[]>([]);
  const [maxReferences, setMaxReferences] = useState(0);
  const [reuseJob, setReuseJob] = useState<ImageJob>();
  const [topazRequest, setTopazRequest] = useState(0);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadedInput, setUploadedInput] = useState<{ id: string; intent: UploadIntent }>();

  const openUpload = () => setUploadOpen(true);
  const uploaded = (asset: ImageAsset, intent: UploadIntent) => {
    selectAsset(asset);
    setMode(intent);
    setReuseJob(undefined);
    setReferenceAssets((current) => intent === "generate" ? [...current, asset] : []);
    setUploadedInput({ id: asset.id, intent });
    setUploadOpen(false);
  };

  const selectAsset = (asset: ImageAsset) => {
    setView("studio");
    setActiveAsset(asset);
    setMaskAssetId(undefined);
    setPreparedOutpaintAsset(undefined);
  };

  const clearAsset = () => {
    setActiveAsset(null);
    setMaskAssetId(undefined);
    setPreparedOutpaintAsset(undefined);
  };

  const updateActiveAsset = (asset: ImageAsset) => {
    setActiveAsset((current) => current?.id === asset.id ? asset : current);
    setReferenceAssets((current) => current.map((item) => item.id === asset.id ? asset : item));
  };

  const removeDeletedAsset = (id: string) => {
    setActiveAsset((current) => current?.id === id ? null : current);
    setReferenceAssets((current) => current.filter((asset) => asset.id !== id));
    setMaskAssetId(undefined);
    setPreparedOutpaintAsset(undefined);
    setUploadedInput((current) => current?.id === id ? undefined : current);
  };

  const toggleReference = (asset: ImageAsset) => {
    setReferenceAssets((current) => {
      if (current.some((item) => item.id === asset.id)) {
        return current.filter((item) => item.id !== asset.id);
      }
      const availableReferenceSlots = mode === "generate"
        ? maxReferences
        : Math.max(0, maxReferences - (activeAsset ? 1 : 0));
      if (current.length >= availableReferenceSlots) return current;
      return [...current, asset];
    });
  };

  const removeReference = (id: string) => {
    setReferenceAssets((current) => current.filter((asset) => asset.id !== id));
  };

  const changeMode = (nextMode: WorkspaceMode) => {
    setMode(nextMode);
    setMaskAssetId(undefined);
    setPreparedOutpaintAsset(undefined);
  };

  const reuseSettings = (job: ImageJob, assets: ImageAsset[]) => {
    const references = job.referenceAssetIds
      .map((id) => assets.find((asset) => asset.id === id))
      .filter((asset): asset is ImageAsset => Boolean(asset));
    setMode(job.operation);
    setReferenceAssets(references);
    setActiveAsset(job.operation === "generate" ? null : references[0] || null);
    setMaskAssetId(job.maskAssetId || undefined);
    setPreparedOutpaintAsset(job.operation === "outpaint" ? references[0] : undefined);
    setReuseJob({ ...job });
    setView("studio");
  };

  const handleMaxReferences = useCallback((maximum: number) => {
    setMaxReferences(maximum);
  }, []);

  return (
    <div className="flex min-h-full w-full flex-col bg-[#0a0a0a] md:h-full md:flex-row md:overflow-hidden">
      <div className="relative z-10 order-2 flex h-[560px] w-full flex-shrink-0 flex-col border-t border-border bg-card/50 md:h-full md:w-[360px] md:border-l md:border-t-0">
        <GenerationPanel 
          activeAsset={activeAsset} 
          referenceAssets={referenceAssets}
          preparedOutpaintAsset={preparedOutpaintAsset}
          maskAssetId={maskAssetId}
          mode={mode} 
          setMode={changeMode} 
          onRemoveReference={removeReference}
          onMaxReferencesChange={handleMaxReferences}
          reuseJob={reuseJob}
          onUpload={openUpload}
          uploadedInput={uploadedInput}
          topazRequest={topazRequest}
        />
      </div>

      {/* Main Area: Studio, Gallery and Queue & history tabs */}
      <div className="relative order-1 flex min-w-0 flex-none flex-col overflow-hidden md:min-h-0 md:flex-1">
        <div role="tablist" aria-label="Image Studio views" className="flex flex-none gap-5 border-b border-border px-3 pt-2 md:px-5">
          {([["studio", "Studio"], ["assets", "Gallery"], ["jobs", "Queue & history"]] as const).map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={view === value} onClick={() => setView(value)}
              className={`border-b-2 pb-2 text-sm font-medium ${view === value ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}
              data-testid={`tab-image-studio-${value}`}>
              {label}
              {value === "jobs" && jobsRunning && <span className="ml-2 inline-block h-2 w-2 animate-pulse rounded-full bg-primary" />}
            </button>
          ))}
        </div>
        {view === "studio" ? (
          <div className="flex h-[420px] flex-none flex-col overflow-hidden p-2 md:h-auto md:min-h-0 md:flex-1 md:p-5">
            {activeAsset && (
              <button type="button" className="mb-2 self-end rounded-lg border border-primary/40 px-3 py-2 text-sm text-primary"
                onClick={() => {
                  changeMode("upscale");
                  setReferenceAssets([]);
                  setReuseJob(undefined);
                  setTopazRequest((value) => value + 1);
                }}>
                Upscale with Topaz
              </button>
            )}
            <ActiveImagePreview 
              asset={activeAsset} 
              onClear={clearAsset}
              mode={mode}
              onMaskUpdate={setMaskAssetId}
              onAssetUpdated={updateActiveAsset}
              onAssetDeleted={removeDeletedAsset}
              onOutpaintPrepared={setPreparedOutpaintAsset}
              onUpload={openUpload}
            />
          </div>
        ) : (
          <div className="flex h-[560px] flex-none flex-col md:h-auto md:min-h-0 md:flex-1">
            <ImageGallery 
              tab={view}
              activeAssetId={activeAsset?.id} 
              selectedReferenceIds={referenceAssets.map((asset) => asset.id)}
              maxReferences={mode === "generate"
                ? maxReferences
                : Math.max(0, maxReferences - (activeAsset ? 1 : 0))}
              onSelect={selectAsset}
              onToggleReference={toggleReference}
              onReuseJob={reuseSettings}
              onUpload={openUpload}
              uploadedAssetId={uploadedInput?.id}
            />
          </div>
        )}
      </div>
      {uploadOpen && (
        <UploadImageDialog
          initialIntent={mode === "generate" ? "generate" : mode === "upscale" ? "upscale" : "edit"}
          onClose={() => setUploadOpen(false)}
          onUploaded={uploaded}
        />
      )}
    </div>
  );
}
