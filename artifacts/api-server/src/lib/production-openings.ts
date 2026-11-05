import { createHash } from "node:crypto";
import { productionAppearance,approvedProductionProp } from "./production-appearance";
import { requireProductionScenery } from "./production-scenery";
import type { ProductionState,ProductionScene } from "./production-types";
import { resolveOpeningCast } from "./production-cast";
import type { NativeComposition } from "./image-native-composition";
export function openingInputs(state:ProductionState,scene:ProductionScene) {
  const cast=resolveOpeningCast(state,scene);
  const {reference}=requireProductionScenery(state,scene);
  const prop=approvedProductionProp(state);
  const ids=[reference.assetId!,...cast.map(c=>productionAppearance(state,c,scene.sceneNumber).assetId),...(prop?[prop.assetId]:[])];
  const style = "film frame matching the visual style of the approved reference images";
  const action = scene.shots?.[0]?.prompt || scene.action;
  const castInstruction = cast.length
    ? `Exactly ${cast.length} character${cast.length===1?"":"s"}, each appearing ONCE, from image${cast.length===1?"":"s"} ${cast.map((_,i)=>i+2).join(", ")}. ${cast.map((character, index) => `Image ${index + 2} is ${character.name}'s approved identity reference. Preserve this reference's exact visible head, face, ears, limbs, body shape, markings, proportions, materials and clothes. The approved image defines the character's appearance, not a species inferred from its name or backstory.`).join(" ")} Each character retains its own distinct identity and features from its assigned image. Do not copy the character reference's plain background.`
    : "Use the location reference and the subjects described in the scene.";
  const prompt=`One ${style} at the location shown in image 1. Keep image 1's environment, layout, scenery and lighting as the entire background. Preserve the visible surroundings as shown in that reference. ${castInstruction} ${prop ? `Exactly ONE recurring prop from image ${ids.length}: ${prop.description}.` : ""} No duplicates, no miniatures, no collage. Scene: ${action}. ${cast.map(c=>productionAppearance(state,c,scene.sceneNumber).description).join(" ")}`;
  const backgroundPrompt = `One ${style}. Preserve the location, geography, layout and lighting of image 1 as the complete setting. Scenery only in the background region. ${prop ? `One recurring prop from image 2: ${prop.description}.` : ""}`;
  const placementSubjects = [...cast.map((character, index) => ({
    name: character.name, referenceIndex: index + 1,
  })), ...(prop ? [{name: "Recurring prop", referenceIndex: ids.length - 1, kind: "prop" as const}] : [])];
  const slot = state.settings.width / Math.max(1, placementSubjects.length);
  const composition: NativeComposition | undefined = placementSubjects.length ? {
    version: 4, backgroundPrompt,
    backgroundReferenceIndexes: [0],
    subjects: placementSubjects.map((character, index) => ({
      ...character,
      name: character.name, referenceIndex: index + 1,
      x: Math.floor((index * slot + slot * .06) / 16) * 16,
      y: Math.floor(state.settings.height * .06 / 16) * 16,
      width: Math.floor(slot * .88 / 16) * 16,
      height: Math.floor(state.settings.height * .9 / 16) * 16,
      prompt: `Place ${character.name} using its approved reference pixels and existing pose.`,
    })),
  } : undefined;
  const sourceKey=createHash("sha256").update(JSON.stringify({ids,prompt,composition,location:scene.location,timeOfDay:scene.timeOfDay,identities:cast.map(c=>c.selectedAssetId),width:state.settings.width,height:state.settings.height})).digest("hex");
  // Approval follows creator inputs, not implementation-specific prompt templates or graphs.
  const approvalKey=createHash("sha256").update(JSON.stringify({ids,action,location:scene.location,timeOfDay:scene.timeOfDay,
    cast:cast.map(c=>({id:c.id,name:c.name,identity:c.selectedAssetId})),prop:prop?.description,
    width:state.settings.width,height:state.settings.height})).digest("hex");
  return {ids,prompt,sourceKey,composition,approvalKey};
}
export function openingCorrectionPrompt(correction: string): string {
  return `Edit this single complete scene image. Preserve its exact cast, faces, materials, outfits, props, location, scenery, lighting and camera except for this requested correction: ${correction}. Do not duplicate characters or objects.`;
}
/** Shared by actual dispatch and tests. Corrections retain the reviewed direction and approved references. */
export function openingGenerationInputs(state: ProductionState, scene: ProductionScene, correction?: string) {
  const inputs = openingInputs(state, scene);
  if (inputs.composition?.version === 4 && correction?.trim()) {
    throw new Error("Pose-preserving placement cannot apply free-text image corrections. Update the approved references or upload an edited composed opening instead.");
  }
  if (correction?.trim()) {
    inputs.prompt += ` Requested correction: ${correction}`;
    if (inputs.composition) {
      inputs.composition.backgroundPrompt += ` Requested scene correction: ${correction}`;
      for (const subject of inputs.composition.subjects) {
        subject.prompt += ` Apply this requested correction where relevant to ${subject.name}, preserving its approved identity: ${correction}`;
      }
    }
  }
  return inputs;
}
export function requireOpening(state:ProductionState,scene:ProductionScene) {
  const inputs=openingInputs(state,scene);
  const opening=scene.opening;
  if(!opening?.assetId || opening.approvedAssetId!==opening.assetId
    || (opening.approvedInputsKey ? opening.approvedInputsKey!==inputs.approvalKey : opening.sourceKey!==inputs.sourceKey)) {
    throw new Error(`Review and approve the current opening image for Scene ${scene.sceneNumber} (${scene.title}) in Create before rendering. It must contain the cast, outfits, props and location together.`);
  }
  return opening;
}
