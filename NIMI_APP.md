# Nimi 2D Studio

Open a local VRM 1.0 file in **角色动作** and play the listening motion. Choose a blink, adjust its closed interval in milliseconds and compare it with the original. The model needs eye bones, bone-based LookAt and a blink morph. The default gaze follows a target in front of the character. Locking the eye curve can move the gaze when the torso moves. Use 并排 for side-by-side playback or 换身体另存 to adapt the motion to another body in a new project.

## Keep editing or play elsewhere

- Motion projects save to this installation’s managed storage. Export an editable JSON project and retain the matching original VRM. The JSON includes edits, AI instructions and candidates. Share it only with intended collaborators.
- Move to the start of an expression and use **＋ 笑容** or **＋ 张口**. Adjust its rise, weight, hold and release. If a smile hides blinking or mouth movement, enable compensation on that smile. Set the preview sliders to zero to check your authored tracks. A smile can also move the lips. Receivers that control the mouth during speech return to the current point in the clip when speech ends.
- Export a VRMA for playback. Supply the exact body separately to a compatible receiver. Importing blinks from a VRMA replaces only the blink track, with millisecond precision and LINEAR interpolation.
- In **原画制皮**, open a static layered SVG or an 8-bit RGB PSD. Check bindings, eye and mouth layers, joints and seams in motion. Save often. A portable `.nrig` contains the original artwork and revisions. GLB export keeps the Listening motion and separate mouth shapes for players that support lip sync.
- If you see two lip lines as the mouth opens, enable **轻微张口时避免双唇线**. Check a soft opening before you save. Undo restores the previous motion.
- To update one layer, select it and use **选择重绘稿** with a layered file of the same aspect ratio, or pick an AI candidate. Review the outline, pivot and color selections in motion before applying. The project stores the accepted layer as pixels. Keep the source file separately for vector editing.
- To add a missing part, select an existing layer and place the new part in front of it or behind it. For an occlusion warning, preview the indicated time and adjust the layer order under **局部重绑**. Check blinking, mouth movement and head turns again.

Previews and exports never change your companion’s selected work. Studio uses no Cubism Core. It does not open proprietary editor projects.

## Optional assistance

If keeping eye contact changes a requested head angle or an expression hides a blink, even the first automatic run leaves a suggestion for review. Compare the resulting angle and eyelid movement before you accept it.

Sign in to Home. Asking a companion sends your instruction and motion parameters through Nimi. Continuous edits produce reviewable suggestions. Only an explicitly selected initial run can apply an approved result locally. For external lean proposals, enable reception for one project and share its ID and revision only with authorized apps.

If a reply is missing, reopen the original project in the same session and choose **核对原任务**. Recovered suggestions wait for review. **停止跟踪** removes only the local receipt. The task can still run and incur charges.

For PNG artwork, use a configured image model that accepts a reference and returns SVG. This sends the reference and prompt for processing. Only submit material you are authorized to share. Cloud tasks can incur charges, even when canceled. Review generated layers manually.

Check Nimi Center for agent and model access. For reproducible errors, contact [Studio support](https://github.com/nimiplatform/nimi2d/issues) without attaching private material.
