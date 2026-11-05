import { useState } from "react";
import { Eye, CheckCircle2, RefreshCw, Upload } from "lucide-react";
import { useUploadAsset } from "@/hooks/image-studio";
import { Button } from "@/components/ui/button";
import type { ProductionState } from "@/lib/production-types";
import type { RunAction } from "./workflow";
export function SceneOpenings({state,run,busy}:{state:ProductionState;run:RunAction;busy:boolean}) {
  const upload=useUploadAsset();
  const [error,setError]=useState("");
  const [count,setCount]=useState(1);
  const [approval,setApproval]=useState<{sceneNumber:number;assetId:string;mediaUrl?:string;key?:string;stale:boolean}|null>(null);
  const [review,setReview]=useState<{sceneNumber:number;expectedDirection:string;direction:string;correction?:string}|null>(null);
  const startReview=(scene:ProductionState["story"]["scenes"][number],correction?:string)=>{
    const direction=scene.shots?.[0]?.prompt||scene.action;
    setReview({sceneNumber:scene.sceneNumber,expectedDirection:direction,direction,correction});
  };
  return <details open={state.story.scenes.some(s=>!s.opening?.assetId)} className="mb-4 rounded-xl border border-border p-3">
    <summary className="cursor-pointer text-sm font-semibold">Scene opening images</summary>
    <p className="my-2 text-xs text-muted-foreground">Before animation, review one complete image per scene. Openings use cutouts of your approved cast, outfits and props, keeping their existing poses without redrawing their bodies. Scene actions do not change these poses. Inspect placement and cutout edges before approving; changed inputs require a fresh composition and approval.</p>
    <label className="mb-3 flex items-center gap-2 text-xs">Versions per generation
      <select aria-label="Versions per generation" className="rounded border border-border bg-background p-1" value={count} onChange={e=>setCount(Number(e.target.value))}>
        {[1,2,3,4].map(n=><option key={n} value={n}>{n}</option>)}
      </select>
      <span className="text-muted-foreground">Queue other scenes while these generate. Cutout placement is deterministic: repeated versions use the same poses and layout.</span>
    </label>
    {state.story.scenes.map(scene=>{
      const ref=scene.opening, approved=!!ref?.assetId && ref.approvedAssetId===ref.assetId;
      const history=[...(scene.openingHistory??[])];
      if(ref?.assetId&&!history.some(item=>item.assetId===ref.assetId))history.unshift(ref);
      const active=history.filter(item=>["QUEUED","RUNNING"].includes(item.status));
      return <div key={scene.sceneNumber} className="flex flex-wrap items-center gap-2 border-t border-border py-2">
        {ref?.mediaUrl && <a href={ref.mediaUrl} target="_blank" rel="noreferrer" title="Inspect scene opening"><img src={ref.mediaUrl} alt={`Scene ${scene.sceneNumber} opening`} className="h-16 w-28 rounded object-contain"/></a>}
        <span className="min-w-0 flex-1 text-sm">{scene.sceneNumber}. {scene.title}<span className="ml-2 text-xs text-muted-foreground">{approved ? "Approved" : ref?.status==="QUEUED" || ref?.status==="RUNNING" ? "Generating…" : "Needs review"}</span></span>
        {ref?.mediaUrl && <Button asChild size="icon" variant="ghost" title="Preview opening"><a href={ref.mediaUrl} target="_blank" rel="noreferrer" aria-label={`Preview opening ${scene.sceneNumber}`}><Eye className="h-4 w-4"/></a></Button>}
        {active.length>0&&<span className="text-xs text-muted-foreground">{active.length} queued / generating</span>}
        <Button size="icon" variant="ghost" title="Review direction and generate" aria-label={`Generate opening ${scene.sceneNumber}`} disabled={busy} onClick={()=>startReview(scene)}><RefreshCw className="h-4 w-4"/></Button>
        <label className={`inline-flex h-9 w-9 items-center justify-center rounded-md ${busy||upload.isPending ? "pointer-events-none opacity-50" : "cursor-pointer hover:bg-accent"}`} title="Upload composed opening">
          <Upload className="h-4 w-4"/><input type="file" className="sr-only" aria-label={`Upload opening ${scene.sceneNumber}`} accept="image/png,image/jpeg,image/webp" disabled={busy||upload.isPending} onChange={async e=>{const f=e.target.files?.[0];if(!f)return;setError("");try{const result=await upload.mutateAsync({data:f});await run("set-scene-opening",{sceneNumber:scene.sceneNumber,assetId:result.asset.id});}catch(cause){setError(cause instanceof Error?cause.message:"Upload failed.");}finally{e.target.value="";}}}/>
        </label>
        <Button size="icon" variant="ghost" title={approved?"Opening approved":"Review and approve opening"} aria-label={`Approve opening ${scene.sceneNumber}`} className={approved?"text-emerald-400 disabled:opacity-100":""} disabled={busy||!ref?.assetId||approved||!["READY","STALE"].includes(ref.status)||!ref.reviewKey} onClick={()=>setApproval({sceneNumber:scene.sceneNumber,assetId:ref!.assetId!,mediaUrl:ref?.mediaUrl,key:ref?.reviewKey,stale:ref?.status==="STALE"})}><CheckCircle2 className="h-4 w-4"/></Button>
        {ref?.status==="STALE"&&<p className="w-full text-xs text-amber-500">Earlier inputs or generation settings differ. Review and approve this existing image without regenerating.</p>}
        {history.length>0&&<details className="w-full text-xs">
          <summary className="cursor-pointer text-muted-foreground">Versions ({history.length}) — preview and approve</summary>
          <div className="mt-2 flex flex-wrap gap-3">{history.map((item,index)=><div key={item.id??item.assetId??index} className="w-32 rounded border border-border p-2">
            {item.mediaUrl&&<a href={item.mediaUrl} target="_blank" rel="noreferrer" title={`Preview version ${index+1}`}><img src={item.mediaUrl} alt={`Scene ${scene.sceneNumber}, version ${index+1}`} className="h-20 w-full rounded object-contain"/></a>}
            <div className="mt-1 flex items-center justify-between">
              <span>V{index+1} · {ref?.approvedAssetId===item.assetId&&item.assetId ? "Approved" : item.status.toLowerCase()}</span>
              <Button size="icon" variant="ghost" title="Review and approve this version" aria-label={`Approve scene ${scene.sceneNumber} version ${index+1}`} disabled={busy||!["READY","STALE"].includes(item.status)||!item.assetId||!item.reviewKey||ref?.approvedAssetId===item.assetId} onClick={()=>setApproval({sceneNumber:scene.sceneNumber,assetId:item.assetId!,mediaUrl:item.mediaUrl,key:item.reviewKey,stale:item.status==="STALE"})}><CheckCircle2 className="h-4 w-4"/></Button>
            </div>
            {item.error&&<p className="mt-1 text-destructive">{item.error}</p>}
          </div>)}</div>
        </details>}
        {ref?.assetId && <p className="w-full text-xs text-muted-foreground">To change a cutout, update its approved reference and regenerate. For custom framing or image edits, upload a composed opening using the upload button above. Free-text image corrections are not applied in pose-preserving mode.</p>}
        {approval?.sceneNumber===scene.sceneNumber&&<section aria-label="Review opening approval" className="w-full space-y-3 rounded border border-border p-3">
          <h4 className="text-sm font-semibold">Approve this image for the current scene?</h4>
          {approval.mediaUrl&&<img src={approval.mediaUrl} alt="Opening selected for approval" className="max-h-96 w-full object-contain"/>}
          <p className="text-xs text-muted-foreground">{approval.stale?"This image was made with earlier inputs or generation settings. Its original generation record will be kept. ":""}Confirm that this image matches your current cast, outfits, props, location and scene direction. Approval uses this image as-is; it does not regenerate it.</p>
          <p className="text-xs">Current direction: {scene.shots?.[0]?.prompt||scene.action}</p>
          <p className="text-xs">Location: {scene.location} · {scene.timeOfDay}. Cast: {scene.characters.join(", ")||"None specified"}.</p>
          <div className="flex gap-2"><Button size="sm" disabled={busy} onClick={async()=>{const result=await run("approve-scene-opening",{sceneNumber:approval.sceneNumber,assetId:approval.assetId,reviewed:true,expectedApprovalKey:approval.key});if(result)setApproval(null);}}>Confirm approval</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>setApproval(null)}>Cancel</Button></div>
        </section>}
        {review?.sceneNumber===scene.sceneNumber&&<div className="w-full space-y-2 rounded border border-border p-3">
          <label htmlFor={`direction-${scene.sceneNumber}`} className="text-sm font-medium">Opening direction</label>
          <p className="text-xs text-muted-foreground">This saves the first-shot direction and determines which production subjects are included. Placement preserves their approved images and existing poses; this text does not re-pose, relight or redraw them. Review the resulting cutouts and placement before approving.</p>
          <div className="flex flex-wrap gap-2" aria-label="Locked production character references">
            {state.characters.filter(c=>c.locked).map(c=>{
              const outfit=state.wardrobes.filter(w=>w.characterId===c.id&&w.fromScene<=scene.sceneNumber&&w.toScene>=scene.sceneNumber).at(-1);
              const portrait=outfit?.assetId&&outfit.approvedAssetId===outfit.assetId?outfit:c.options.find(o=>o.assetId===c.selectedAssetId);
              return <div key={c.id} className="text-xs">{portrait?.mediaUrl?<img src={portrait.mediaUrl} alt={`${c.name} approved reference`} className="h-24 w-20 rounded object-contain"/>:<span>Reference preview unavailable</span>}<div>{c.name}</div></div>;
            })}
          </div>
          <textarea id={`direction-${scene.sceneNumber}`} className="min-h-28 w-full rounded border border-border bg-background p-2 text-sm" value={review.direction} onChange={e=>setReview({...review,direction:e.target.value})}/>
          {review.correction&&<p className="text-xs">Additional correction: {review.correction}</p>}
          <div className="flex gap-2"><Button size="sm" disabled={busy||!review.direction.trim()} onClick={async()=>{const result=await run("generate-scene-opening",{...review,count});if(result)setReview(null);}}>Confirm direction & generate</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>setReview(null)}>Cancel</Button></div>
        </div>}
      </div>;
    })}
    {error&&<p role="alert" className="text-xs text-destructive">{error}</p>}
  </details>;
}
