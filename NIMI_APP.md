# Nimi 2D Studio

Continue a recent project or start with a VRM character, layered artwork or a single illustration. Select the project title to rename it. Previews and exports leave your companion’s current work unchanged.

## Edit a motion

Choose **制作动作** and open a VRM 1.0 with eye bones, bone-based LookAt and blink morphs. Play the motion. Select a blink or expression on the timeline to edit its timing or intensity. Drag the clip to move it, or use the ＋ on a track to add one at the playhead.

- Choose **查看姿态** to inspect lean and gaze. Gaze compensation keeps the character looking at the target as you change the lean. If too much eye white shows during a blink, **试试头眼配合** previews a small head lift and less upward eye rotation. Accepting it changes only the head angle. Locking eye curves disables this option and can shift where the character looks.
- Select **并排** to compare a candidate or revision with your current motion. Select a blink to see when the eyes reopen in each version. The read-only properties describe the preview. **返回编辑** restores your selection and playhead.
- A smile can move the lips or hide a blink. To preserve a blink or jaw movement, select the smile clip and enable **眨眼或张口时减弱笑容**. The exported animation includes this adjustment even when the model declares no override. Overlays in **试演** stay in the preview. Players that take over mouth movement during speech return to the current frame when speech ends.
- Motion edits save automatically on this device. After restarting, you can resume at the same frame with your draft and review choices. Select a partner again before sending. Unsent text and review selections stay on this device. Under **导出**, choose VRMA for playback with the exact original VRM. The editable JSON includes changes, prompts and suggestions. Keep the VRM and select both files together under **打开工程** to continue editing elsewhere. **更换角色并另存** adapts a motion to another body in a new project.
- Importing blinks from a VRMA replaces the blink track alone, with millisecond precision and LINEAR interpolation.

## Animate artwork

An automatically saved first draft opens in **一起改**. Click the character to play or pause, then describe what you would like to change. For example, soften the eyes, then change the hair movement while keeping that gaze. **对照试放** plays the current and proposed versions side by side. A useful take can have minor imperfections. The assistant explains visible limits. You decide which changes to keep. You can carry on editing while you wait. Where the edits overlap, your version stays selected until you decide.

If the assistant asks which effect you prefer, reply directly, even after reopening the project. When there is also a trial to review, choose **保留当前版，接着说** to answer without applying it. Choose **另提要求** to leave that exchange and start a new request. Accepting an edit saves its clarifying questions and answers with the edit, including in exported NRIG files.

During playback, **看变化处** zooms in on a change found in the sampled frames. Click either image to magnify the same spot in both versions. Click again to return. **左右互换** swaps the two views without interrupting playback. You can ask for a lock of hair, a sleeve or a hem to trail the motion. To restore its timing, select that independently moving layer and set **摆动延后** to 0 under **绑定**. To add a breeze, tell the assistant which loose hair or scarf ends to move and in which direction. After accepting, select the layer and open **绑定** to change or remove the breeze. You can also adjust closing, holding the eyes closed and reopening independently.

When you open an NRIG file, choose **一起改 → 添加参考图** to use a painting as a reference. Compare the character and pose side by side, confirm your choice, then save the project. Use **找回原画** to reconnect a missing original. Pairing works locally. The reference image stays out of exported projects.

In **一起改**, a project linked to its original artwork on this device can show your first brief and the assistant’s comments on that draft. When you confirm an edit, the assistant can use that exchange to understand what you mean. Your latest choices take priority. Exported NRIG files omit this exchange.

You can ask to keep the full composition in the first brief or ask to restore it later in **一起改**. Studio needs the original, fully opaque image at the same canvas size. The background becomes a separate layer. Studio fills covered areas locally. Check the moving edges before accepting the change.

Motion edits and background restoration need only a vision model. Each request shows the media, recent changes and instructions it will send, and the maximum number of calls. Choose additional painting only when needed. Accepted changes and requests stay with the project through undo, redo and reopening. An exported NRIG includes accepted feedback. Use GLB for playback.

Choose **让原画动起来**, pick a PNG or JPEG, and describe the motion you want. Studio converts JPEGs to PNG locally in the displayed orientation and leaves your original intact. Both the original and the PNG must fit within 32 MiB. Transparent or solid backgrounds are easier to separate. For a character in a scene, check for missing hair tips, openings and props. If you have a layered SVG of the same composition, use **选择分层 SVG** to extract the drawing locally. The SVG supplies closed eyes, the open mouth and details hidden behind other parts. Check the eyes, lips, collar and wrists in motion before saving. Keep both source files for further edits.

Choose **导入分层稿** and open a static SVG or an 8-bit RGB PSD with named layers. Select a part on the canvas or search by name or body part. Hold Shift to select multiple layers. Scrub the timeline to inspect the cuff and wrist as the selected outline follows the pose.

- Preview head turns, eye and mouth changes and arm movement. Check the hair tips, collar and sleeve seams. If the lips get thin, try **张口时保留原画唇形**. This option requires matching strokes in the two mouth layers. For replacement frames with doubled outlines, try **轻微张口时避免双唇线**.
- Select an arm or sleeve and adjust its inward bend in **绑定**. The hand and sleeve on that side follow the existing arm timing. Edits stay at the playhead. Choose **查看内收** to inspect the pose and **返回** to go back. If clothing hides the hand, bring the arm and sleeve in front together. This changes their stacking order for the entire take and can be undone.
- Use **图层** for binding, pivots and stacking order. Select a region or sample a color to protect skin in a shared layer. Under **重绘**, open layered artwork of the same aspect ratio to replace one layer or add a missing part in front of or behind it. Preview the change before applying. Keep the source for vector edits because the project stores the accepted pixels.
- If an outline remains after an arm moves away, select the layer underneath. When **修补残影** is available in **图层**, compare both versions in motion and at rest. By default only the lower layer changes. Choose **让轮廓跟随前景** to move the outline with the foreground. This edits both layers in one undoable step. Edges may look slightly different at other zoom levels. If the assistant proposes moving an outline, Studio names both layers for your review. The proposal stays separate from your work.
- Ask for gentle breathing or occasional blinks while the character waits. You can adjust them under **动作 → 桌面待机**. Choose **看待机** to watch, then return to the same point in the listening gesture. A character resting with eyes closed can breathe but cannot blink again. Compatible players loop the GLB’s Idle animation between gestures.
- Try **脸部朝向** for a local face turn that leaves the body motion in place. Watch the eyes and chin closely. Available movement depends on the visible outline and occlusion.
- Choose **保存** to save on this device, or **保存到本机** when opening an NRIG file. If **未保存** still appears, save your latest changes before leaving. The original project stores unsent feedback and review choices locally. Reopening it sends nothing. A copy keeps the layer selection and playhead. Copies and exports omit unsent feedback and review choices. Local projects and copies remember the paired illustration. Export an editable NRIG to retain the layered source, bindings and history. Opening a file starts a separate project without access to the local reference or pending proposals. The GLB includes the animation and a transparent cover of the character at rest with your current colors and contours. Compatible players can drive the mouth during speech.
- If the motion extends past the artwork, open **导出** and choose **预览** beside **原画幅动画**. Scrub or play to check the edges. **原画幅动画** exports only what fits inside the frame. **动画** keeps the full motion. The editable project stays intact.

Studio runs without Cubism Core. Proprietary editor projects are unsupported.

## Optional assistance

Use **建议** to send the instruction and motion parameters through Nimi to a companion. The model file stays local. Review suggestions individually. If you use only some changes or choose **暂不采用**, open **再看未采用的建议** to review the rest. Studio checks them against the current motion. Only an explicitly requested first draft can apply automatically after all checks pass and while your working position remains unchanged. Review any gaze compensation that changes a requested head angle or expression mix that hides a blink. When receiving lean proposals from another app, share the project ID and revision only with authorized apps.

If the original image is still linked to the current take, select one to four layers and choose **检查亮边** to compare outlines on dark and light backgrounds. Keep intentional highlights. One undo restores all layers in an accepted adjustment. For a cropped portrait, select an affected sleeve and use **保持画面下缘平齐** in **绑定** to control its bottom edge.

If background color shows through a curl, open the candidate from **制作记录** and select one original layer. Enable **框选** and drag around the affected edge and a little clean background. Choose **去底色**. Pick a solid color to keep on the left and the background or stray color on the right. Check the effect on dark and light backgrounds before applying. Only the selected part of this layer changes, and you can undo it.

With **框选** checked and focused, use the arrow keys to move the box or hold Shift to resize it. In the color picker, use the arrow keys to move and Space to sample.

If a hand rests on a stationary object, select the **场景道具** layer. Choose **单手扶稳** in **绑定**, then pick the hand and its cuff or forearm. Scrub to compare. Keep the original motion if the hand only passes in front of the object. Choose **解除支撑** to release it.

For a rigid object held in both hands, keep each hand, each cuff or forearm and the object on separate layers. Select the object, choose **双手握持** in **绑定**, then pick each hand and its cuff. Scrub and switch between the original and the preview at the same instant. Check the wrists and any paint revealed behind the object. Applying the grip replaces the object's previous attachment and preserves the motion curves. Choose **解除握持** to release it. From a hand or cuff, choose **查看握持** or **查看支撑** to reach the object and release the contact.

An arm crossing the body or a pair of crossed legs can confuse automatic side assignment. Select an arm, sleeve or leg, open **绑定** and choose **左侧** or **右侧** from the character’s perspective. Scrub to check the joints. Choose **自动** to infer the side from its position again.

Choose **场景道具（静止）** in **绑定** for furniture and other props that stay in place. Attach carried items to the moving part that holds them. A layer marked **未绑定** still needs a decision before animation export.

In **动作**, choose **对照眼神** to compare several looks at the same point in the turn. Click a portrait to try the original direction, a centered position, or a glance toward either side of the picture. When both lids and the visible pupils allow it, try **抬眼** or **垂眼**. To fine-tune the height use **上下视线**. Negative values look up. Judge the result on the whole face. **查看眼神** jumps to the turn and offers a way back to your playhead. Undo restores the previous look.

A take opened from **制作记录** uses the original image for iris calibration. An NRIG file without a linked reference uses its layered drawing. Painted eyes use the accepted eye study. If a glance looks off, select the white or iris of an eye cut from the source. Choose **校准虹膜** and draw a box around the iris. Toggle between the iris and the white of the eye. Move the slider to compare both versions. Some edits change only the layers. If a color adjustment will affect different strokes, check the preview and confirm it before applying. An iris adjustment leaves the lids in place. If the lash layer contains part of the pupil, choose **整眼** and draw a box around the entire eye and lash line. Switch to **虹膜** to refine the pupil within the dashed box. **还原选区** resets the selection. This changes only the selected eye and the paint behind it. The other eye, lips and motion curves stay intact. You can repeat this locally after reopening an NRIG.

If all visible eyes are closed in your source, the assistant can use an approved drawing to propose open eyes. Only the selected eye regions are used. Check the proposed shape and iris color. **闭眼开始** starts the motion with closed eyes, opens them, blinks and returns to rest.

For a profile with only one visible eye, the assistant can mark the outer edge of the nose bridge and animate the visible eye and mouth. Check that the character stays in profile throughout the turn.

If hair or a prop completely covers one eye, the assistant can animate only the visible eye and mouth. The assistant can fill gaps behind the object with nearby color from the face layer, without drawing a hidden eye. Select the face and open **绑定** to find the covering layer. Check the turn and blink. If the movement reveals the missing eye, fill in the missing drawing or adjust the cover before exporting.

Separate strokes that did not make it into a layer appear in the comparison. The assistant can keep them on a separate layer, attach them to the right part or identify them as scenery. If a first cut missed eye details, the assistant can compare a local repair with your source. The original stays intact.

In **分区和原画对照**, compare the original, the cut, and the restored strokes. The assistant can borrow texture from the same layer, recover erased strokes, or repair just the paint revealed by movement. If the cut lost a stroke between two layers, the assistant can trace it from the original and extend the paint under the foreground. During playback, check gaps between fingers, hair and cuffs and look for stray lines in copied textures. If a stationary prop has lost a detail, select it and choose **图层 → 从原画找回细节**. Pick only missing artwork and leave real openings clear. This requires the original image in its production record. It is unavailable when opening an NRIG file alone. The assistant can undo its latest local edit. Submitted drawings still count against the drawing limit.

After separating the layers, the assistant can use a close-up to check whether eyes are open, closed or hidden. If an action was unavailable and confirmed unexecuted, the assistant can choose again once within the approved limit. That decision counts toward your usage. An uncertain result pauses work.

If the first partition is rejected for exceeding the input limit, the assistant may use a smaller reference for another drawing within the approved budget. Fine details may be harder to separate. Studio still takes the paint from the original at full resolution. A new drawing can incur another charge.

During production, choose **试播草稿** to watch an early draft while the assistant keeps working. Choose **试播新版** when a new version is ready. Previewing makes no additional model calls.

If a smile breaks up during speech, ask the assistant to separate the teeth and lower lip. Check the corners of the mouth before accepting, especially in a small portrait or where reflections are bright.

The assistant reopens the project and plays the exported animation. It compares the result with the original and your request. You can review observations about glints, collars, cropping and occlusion. A damaged project, a missing binding or failed playback blocks completion. Uncertain results stay as candidates. Automatic local saving requires your permission for a first creation and stops if you take over. Only you can change your companion’s adopted work.

From **工程**, open **制作记录** and choose a layered take with its eyes and mouth separated. In **动作**, play or scrub the motion and check the face or shoulders up close. Switching to the original, key frames or a comparison pauses playback. Return to **动作** to continue or choose **打开工程，继续改** to edit at the same time and zoom. Select a blink, mouth or shoulder thumbnail to see that moment up close. Choose **眼神** to compare the source, iris selection, turn and return for each eye. With the project open, choose **对照眼神**. The distance shows how far the iris strokes travel inside the eye. Check the image to judge eye contact. Reviews on this screen run locally.

In **动作**, use **张口节奏** for one gentle opening or two speaking beats. This changes the listening clip. The player still controls live lip sync.

When the assistant needs your input on a first draft, reply below the review. Choose **继续制作** to check the cost. Confirming adds your answer to the existing request and continues from the saved work. Leave the reply blank to keep the original instructions. Choose **改要求，另做一版** to start from the same image with a different request. The earlier take stays in **制作记录**. Review the model and cost again before starting.

For a cord, ribbon or film strip held at several points, select its layer and choose **绑定 → 多点牵引**. Pick the numbered points that actually attach to hands or a support. Leave sliding overlaps free. Choose **试放** and scrub the motion to check the ends and bends before accepting. You can change or release the attachments later.

If a pose depends on a piece of furniture or a prop, check the cut on its own. The assistant can bring back a missing support. You can also choose **圈选静物** under **动作** to trace just the part you want behind the character. Check the overlaps and openings before keeping the new layer. To remove stray background paint later, select the added layer and choose **修整静物**. Check the marks in red before erasing them.

For a source with an opaque background, preview **原画背景** under **动作**. Studio fills hidden areas locally from nearby paint. Large movements may reveal blurred edges. Toggle it off to return to the transparent preview. Choose **打开带背景的工程** to keep the scene as a separate, stationary layer you can edit or undo.

With a single image, choose **让原画动起来** and describe the movement. Select a vision model with tool support and a drawing model that accepts reference images and can produce PNG region maps or layered SVG. The 24-step option allows extra inspections and repairs with the same three drawings as the 16-step option. Additional model calls can cost more. Each model step can take up to five minutes. Reasoning may consume part of its output limit. Set a limit, check the charges and choose **同意并开始制作**. The assistant can cut out the original brushwork with a region map, separate facial features or use a layered drawing. Switch between **原画** and **试放画面** to check turns and blinks. Open **原画对照** to see the reference, rest pose and movement at the same scale. Check hands, props and the edges of the picture. Numbered close-ups follow when available. Reopening a saved take for this comparison runs locally without a model call.

Open a candidate to refine occlusions and cuts. Select one clothing or prop layer, choose **框选**, drag a rectangle and choose **把框选部分拆成新图层** under **图层**. The new piece retains its current color. Bind it independently or choose a layer to follow. Each cut or facial correction can be undone in one step. Automatic cuts can lose detail or leave gaps, so watch the full animation before delivery. Saving or previewing a project leaves the companion’s current appearance unchanged.

Your reference, progress and candidates are kept in this app’s local Nimi storage. The vision model receives your reference, instructions, production steps and preview frames. The drawing model receives the reference or a face crop and drawing directions. A model with mask support can also receive a black-and-white selection to restore paint hidden behind a prop or clothing. Each request counts against your drawing limit. Studio takes only hidden pixels in that selection, and the edit can be undone. Choose **检查并补画遮挡处** in **制作记录** for a separate check of a saved candidate. It can use up to six inspection steps and one masked drawing without changing the motion or bindings. Only submit permitted material. Choose **完成这步后暂停** to pause after this step, then reopen **制作记录**. Retrieving a saved drawing does not request a new drawing. Continuing may use additional model calls. Use **重新检查候选** to start a separate review of a saved candidate with the currently selected vision model, or reuse a saved region map. A candidate review allows six steps. Reusing a region map allows ten steps for layer assignment and facial corrections. Both keep the original project intact. Neither option requests another drawing.

Choose **沿用睁眼试稿继续** to finish separating eyes and lips using the saved eye study. You decide whether to keep the eye shape and color.

When **用已画好的分区继续** is available, Studio can use the saved separation to try another take without requesting a new drawing. It leaves any unconfirmed earlier request alone.

Cloud tasks can incur charges even if canceled. If a result is missing, reopen the motion project in the same session and choose **核对原任务**, or look up the previous request in the artwork panel. **停止跟踪** removes the local record only. The task may still run and incur charges.

Sign in to Home and check Nimi Center for companion and model access. Report reproducible issues to [Studio support](https://github.com/nimiplatform/nimi2d/issues) without attaching private materials.
