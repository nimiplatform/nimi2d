# Nimi 2D Studio

Turn a portrait or layered drawing into a character that breathes, blinks and responds, or edit VRM 1.0 motions and export GLB or VRMA. Use only material you have permission to use.

## Desktop and Web

- **Start locally without signing in**: On Web (`guest-preview`) or before connecting a Nimi PC, open **试玩示例角色** to explore the built-in layered character, choose **导入分层稿** for a local PSD or SVG, choose **制作动作** for a local VRM 1.0 character, or choose **打开工程…** for an `.nrig` file or a JSON + VRM pair. All timeline editing, layer binding, previews and local file exports (GLB, NRIG, VRMA, JSON and layered source) run locally in the studio.
- **Connect Nimi on demand**: Saving projects to your Nimi PC library, opening saved projects or **制作记录**, generating or refining artwork with AI models, and asking a companion to refine VRM motions connect to your Nimi PC through Nimi Center only when you choose those actions.
- **Desktop-only integration**: **接收其他应用的建议** lets authorised desktop apps propose VRM lean adjustments in the desktop version of Nimi 2D Studio and is not available in the browser.

## Start with one picture

Choose **让原画动起来** and select a PNG or JPEG. Describe the movement you want. Try “Breathe softly while you wait. When I speak, turn to look at me with a slight smile.”

Plain or transparent backgrounds work best. Files must fit within 32 MiB, including the PNG that Studio creates locally from a JPEG. Studio leaves your original intact.

1. In Nimi Center, choose a vision model with tool support and an image model that accepts references and produces PNG region maps or layered SVGs.
2. Set a usage limit and select **核对模型与费用**. The vision model receives your artwork, instructions and previews. The image model receives instructions and your artwork or a face crop. Repairs may include a mask.
3. Select **同意并开始制作** to proceed. The call limit does not cap the cost. Cloud usage may still be billed after you pause or stop.

Use **试播草稿** to watch a draft without another model call. Check the hair, collar and anything the character holds during turns. If the assistant painted open eyes, check their shape and colour.

If you opt in, Studio can save and open the first draft locally once checks pass. Changing your editing position or taking over prevents automatic saving. For a draft awaiting review, answer the assistant’s question or choose **打开工程，继续改** to start editing.

## Refine what you see

In **一起改**, click the character to pause. Try “He looks a little stiff. Can he relax?” Then “I liked the jacket better before. Keep the new breathing.” Use **看待机** to watch the idle loop.

Choose **试做一版** to review usage before confirming. If you paused in the idle loop, the assistant can see that frame. The assistant sees the current work, recent edits and your request. It may receive the reference, original brief, initial review and related conversation. Motion-only requests use the vision model. Tick **必要时补画一处遮挡** to allow one image repair.

Keep editing while you wait. Compare versions in **对照试放** and zoom in with **看变化处**. Select changes and choose **采用修改**, or keep your current version and continue the conversation. Conflicts default to your edits. You can undo or redo an accepted change. If a moving hand leaves a second outline, ask for a repair while you watch it. Moving a line onto the foreground changes two layers together. Use **先看效果** to compare them before choosing.

## Start with layers

Choose **导入分层稿** for named layers in a static SVG or an 8-bit RGB PSD. To extract details from an illustration using a matching layered SVG, open the illustration first and choose **选择分层 SVG**. Both paths work locally without model calls.

Click a part to edit it in **图层**. Use a selection or colour sample to adjust one sleeve without tinting the skin. For resting arms with matching sleeve settings, try **衣袖随转身** in **动作**. If export is blocked, check how unbound layers (**未绑定**) should move. Use **场景道具（静止）** for stationary props.

## Animate a VRM character

Choose **制作动作** and select a VRM 1.0 character with eye bones, bone-based gaze and a blink morph. Select a blink on the timeline, choose 80 ms and click **延长停顿**. Compare when the eyes reopen with **并排**.

- Adjusting the lean preserves the gaze target by default. Locking eye curves can let the gaze drift. If a smile weakens a blink, select the smile clip and try **眨眼或张口时减弱笑容**. Overlays in **试演** are previews only.
- In **建议**, ask a companion to help. Nimi sends your request and motion settings. The character file stays local. Cloud charges may apply. Automatic local acceptance requires your opt-in and a first draft that passes checks. Review later suggestions individually. Revisit skipped ones in **再看未采用的建议**.
- Enable **接收其他应用的建议** separately in the desktop version to let authorised apps propose lean changes using the project ID and revision. You review each proposal. This option is unavailable in the browser.

## Save and export

- For **2D projects**, choose **保存**. Reopen from **工程** to return to the saved frame. If you saved during idle, **回到倾听** takes you back to your place in the listening gesture. NRIG includes the layered source, rig, revisions and accepted feedback with its related conversation. Reference images, unsent drafts and review selections stay local. Opening an NRIG starts a separate project. Pair a reference locally in **一起改** with **添加参考图** or **找回原画**.
- For **2D playback**, choose **动画 · GLB** to keep the full motion. Preview **原画幅动画** before exporting as it crops to the original frame. Idle loops and speech-driven mouths need player support. Studio works without Cubism Core and cannot open proprietary editor projects.
- **VRM projects** save automatically on your Nimi PC when connected. In local guest mode, edits stay in memory for immediate VRMA and JSON export, or choose **保存到 Nimi 工程库** in the export menu to sync to your Nimi PC. Export JSON to keep edits, instructions and proposals. In **打开工程**, select the JSON and original VRM together. For playback, pair the VRMA with that same VRM.

Saving, previewing and exporting leave your companion’s appearance unchanged. Choose the work and display app in the companion’s appearance settings in Home.

## Resume interrupted work

Studio stores artwork, progress and drafts in local Nimi app storage. Choose **完成这步后暂停** to pause after the current step. Reopen **制作记录** in **工程**. Viewing saved results uses no model calls. Further work or reviews may incur charges.

If the first region map request exceeds the input limit, the assistant may use a smaller reference for another drawing within budget. Colours still come from the original. If no layers are ready, **查找同一张原画的分区图** looks for an existing map locally. Confirming a new take from the map uses only the vision model and saves a separate draft.

If a result is uncertain, check the original request before trying again. For a missing drawing, open **找回绘图结果** and choose **按原请求查找**. For companion suggestions, reopen the motion project in the same session and select **核对原任务**. **停止跟踪** removes the local record only. The task may still be running.

Check Nimi Center for missing models or companions. You can also [report a problem](https://github.com/nimiplatform/nimi2d/issues). Please omit private artwork.
