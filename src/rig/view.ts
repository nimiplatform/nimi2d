export const layout = `
<div class="bar">
  <button id="undo" aria-label="撤销" title="撤销" disabled><svg viewBox="0 0 24 24"><path d="M10 4 4 10l6 6M4 10h9q7 0 7 8"/></svg></button>
  <button id="redo" aria-label="重做" title="重做" disabled><svg viewBox="0 0 24 24"><path d="m14 4 6 6-6 6M20 10h-9q-7 0-7 8"/></svg></button>
  <button class="name" id="title" title="更改工程名称">原画</button>
  <span id="saved" role="status"></span>
  <button id="save" disabled>保存</button>
  <button id="copy" disabled>另存副本</button>
  <button id="export" class="primary" popovertarget="rig-exports">导出 <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
  <div id="exports" popover>
    <button id="deliver" disabled>动画 · GLB<small>保留完整动作和口型</small></button>
    <div id="framed" hidden>
      <button id="framedFile">原画幅动画 · GLB<small>裁掉伸出画框的部分</small></button>
      <button id="framePreview" aria-label="预览原画幅">预览</button>
    </div>
    <button id="carry" disabled>工程 · NRIG<small>含原稿、绑定、编辑记录和已采用的修改意见</small></button>
    <button id="sourceFile" disabled><span id="sourceKind"></span><small>用于绘图软件，不含后续编辑和动作</small></button>
  </div>
</div>
<aside class="column source-layers">
  <div class="row">
    <h2 id="layerTitle">图层</h2>
    <button id="none">清除选择</button>
  </div>
  <input type="search" id="findLayer" placeholder="搜索图层或部位" aria-label="搜索图层或部位" />
  <div id="layers" class="layers"></div>
</aside>
<section class="stage-area">
  <div class="row view-tools">
    <button id="backdrop" aria-pressed="false" hidden>原画背景</button>
    <button id="scenePiece" aria-pressed="false" hidden>圈选静物</button>
    <select id="focus" aria-label="查看部位"><option value="all">全身</option><option value="page">原画幅</option><option value="face">面部</option><option value="chest">肩袖</option></select>
    <label><input id="original" type="checkbox"/>原稿</label>
    <label><input id="wire" type="checkbox"/>网格</label>
    <label><input id="solo" type="checkbox"/>隔离</label>
    <label><input id="crop" type="checkbox"/>框选</label>
    <label hidden><input id="compare" type="checkbox" disabled/>参考图</label>
    <button id="eyeStudy" hidden aria-haspopup="dialog">对照眼神</button>
  </div>
  <div class="viewport">
    <div class="intro" id="intro">
      <h2>打开原画</h2>
      <button class="primary" id="pick">选择分层稿</button>
      <p>RGB 8 位 PSD 或静态 SVG</p>
      <button id="trySample">试玩示例角色</button>
      <button id="png">选择 PNG 或 JPEG 原画</button>
    </div>
    <input hidden type="file" id="file" accept=".svg,.psd,.nrig"/>
    <canvas id="canvas" hidden tabindex="-1" aria-label="原画画布"></canvas>
    <img id="comparison" alt="参考图" hidden/>
    <img id="film" alt="当前候选的动作画面" hidden/>
    <div id="detailsView" role="region" aria-label="同一位置的原画、静止与动作对照" tabindex="0" hidden></div>
    <div id="filmViews" class="segments" hidden>
      <button id="still" aria-pressed="false">原画</button>
      <button id="motionView" aria-pressed="false" hidden>动作</button>
      <button id="frames" aria-pressed="true">试放画面</button>
      <button id="reviewGaze" hidden aria-haspopup="dialog">眼神</button>
      <button id="zoomParts" aria-pressed="false" hidden>局部对照</button>
    </div>
    <div class="frame" id="frame" hidden></div>
  </div>
  <div class="playbar">
    <div class="row">
      <button id="reset" aria-label="回正" title="回到起点"><svg viewBox="0 0 24 24"><path d="M5 5v14M19 5 8 12l11 7z"/></svg></button>
      <button id="play" disabled>播放</button>
      <button id="idle" hidden aria-pressed="false">看待机</button>
      <span class="timecode" id="timecode">0 ms</span><button id="locate" hidden></button><span></span><small class="legend"><i>转头</i><i>闭眼</i><i>张口</i></small>
    </div>
    <div class="take">
      <div class="marks"><span>0</span><span>0.8s</span><span>1.6s</span><span>2.4s</span><span>3.2s</span></div>
      <svg id="curves" viewBox="0 0 800 50" preserveAspectRatio="none"></svg>
      <input class="time" id="time" type="range" min="0" max="3200" value="0" aria-label="倾听时间"/>
      <span id="cursor"></span>
    </div>
    <input type="range" id="idleTime" min="0" step="1" value="0" hidden aria-label="待机时间"/>
  </div>
</section>
<aside class="column controls">
  <nav class="sections" aria-label="原画属性">
    <button data-pane="animate">动作</button>
    <button data-pane="feedback" id="talkTab">一起改</button>
    <button data-pane="layer">图层</button>
    <button data-pane="generate">分层</button>
  </nav>
  <div class="scroll">
  <div id="editing" hidden>
    <div class="block" id="animate">
      <h2>头部与眼口</h2>
      <label id="restEyes" hidden><input type="checkbox" id="closedAtRest" /> 闭眼开始，睁眼后眨一次，再闭眼</label>
      <div id="motion"></div>
      <h2>桌面待机</h2>
      <div id="idleMotion"></div>
      <label class="row"><input type="checkbox" id="idleBlink" /> 休息时偶尔眨眼</label>
      <details><summary>动作信息</summary><p id="info"></p><p>发梢与袖摆随转头和摆臂变化。左眼补偿只影响转头时的半闭眼。</p></details>
    </div>
    <section class="block" id="layer" hidden>
      <div class="row part-title">
        <h2 id="part">选择图层</h2>
        <button id="repairTrail" aria-haspopup="dialog" hidden>修补残影</button>
        <button id="spill" aria-haspopup="dialog" hidden>去底色</button>
        <button id="checkFringe" hidden>检查亮边</button>
      </div>
      <button id="split" hidden>把框选部分拆成新图层</button>
      <button id="findPaint" hidden>从原画找回细节</button>
      <button id="trimPiece" aria-haspopup="dialog" hidden>修整静物</button>
      <nav class="segments" id="editTools">
        <button data-tool="bind">绑定</button>
        <button data-tool="shadeTool">调色</button>
        <button data-tool="redrawTool">重绘</button>
      </nav>
      <div class="tool" id="bind">
        <small>绑定部位</small>
      <select id="role" aria-label="绑定部位"></select>
      <div id="sideRow" hidden>
        <small>角色的哪一侧</small>
        <div id="armSide" class="segments" role="group" aria-label="角色的哪一侧">
          <button id="sideAuto">自动</button>
          <button id="sideLeft">左侧</button>
          <button id="sideRight">右侧</button>
        </div>
      </div>
      <button id="hold" hidden>双手握持</button>
      <button id="flex" hidden aria-haspopup="dialog">多点牵引</button>
      <button id="unpin" hidden>解除牵引</button>
      <button id="eyeCover" hidden></button>
      <button id="alignIris" hidden>校准虹膜</button>
      <small id="holdHint" hidden></small>
      <label id="cutRow" hidden><input type="checkbox" id="keepBottom"/> 保持画面下缘平齐</label>
      <label id="followRow" hidden>跟随图层<select id="follow" aria-label="跟随图层"></select></label>
      <small id="linkedHint" hidden>将随所选图层移动。选「独立运动」可恢复本层控制。</small>
      <div id="joint"></div>
      <div id="armOrder" hidden>
        <button id="liftArm"></button><small>整段动作生效，可撤销。</small>
      </div>
      <div id="stack" hidden>
        <label>画序参考层<select id="behind" aria-label="画序参考层"></select></label>
        <button id="raise">移到参考层前面</button>

      </div>

      <p id="sleeveNote" hidden>改变袖型将重算这只袖子的网格。保留动作和相对支点，请检查袖口与手臂的搭接。</p>

      </div>
      <div class="tool" id="shadeTool" hidden>
      <p id="selection">选择图层或拖动框选。上衣可能和皮肤共层，请框选布料或取样。</p>
      <div id="shade"></div>
      <div class="row"><button id="sample" aria-pressed="false">在画面取色</button><span id="swatch" hidden></span><button id="clear">清除范围</button></div>
      <div id="tolerance"></div>
      <button id="apply">应用到所选图层</button>

      </div>
      <div class="tool" id="redrawTool" hidden>
        <p>替换一层或补入新图层。选择画布比例相同的分层稿。</p>
      <div class="row">
        <button id="redrawFile">选择重绘稿</button>
        <input id="redrawInput" type="file" accept=".svg,.psd,.svg.txt" hidden/>
        <button id="redrawAi" hidden>选用 AI 候选图层</button>
      </div>
      <div id="redraw" hidden>
        <p id="donorName"></p>
        <label>处理方式
          <select id="placement" aria-label="处理方式">
            <option value="replace">替换所选层</option>
            <option value="front">在所选层前面补入</option>
            <option value="back">在所选层后面补入</option>
          </select>
        </label>
        <label>重绘稿中的图层
          <select id="donorLayer" aria-label="重绘稿中的图层"></select>
        </label>
        <label id="insertBinding" hidden>新图层的绑定部位
          <select id="insertRole" aria-label="新图层的绑定部位"></select>
        </label>
        <div class="redraw-pair">
          <div>当前图层<canvas id="beforeLayer" width="108" height="78"></canvas></div>
          <div>候选图层<canvas id="afterLayer" width="108" height="78"></canvas></div>
        </div>
        <p id="mapping" class="warn"></p>
        <label id="bindingChoice"><input type="checkbox" id="keepBind" checked/> 保留手调幅度、相对支点和袖型</label>
        <label id="shadeChoice"><input type="checkbox" id="keepShade" checked/> 在原选区重用这一层的调色</label>
        <div class="row">
          <button id="previewLayer">试放这一层</button>
          <button class="primary" id="adoptLayer" disabled>采用这一层</button>
          <button id="dismissLayer">收起</button>
        </div>
        <p id="previewNote"></p>
      </div>

      </div>
    </section>
  </div>
  <section class="block" id="feedback" hidden>
    <div id="conversation"></div>
    <p class="request" id="pendingRequest" hidden></p>
    <section id="proposal" hidden>
      <p class="request" id="lastRequest"></p>
      <p id="reply"></p>
      <p id="approval" class="warn" hidden></p>
      <details id="differences">
        <summary id="changeTitle">选择改动</summary>
        <div id="changeList"></div>
      </details>
      <button id="watchChange" class="primary">对照试放</button>
      <div class="row">
        <button id="keepChange">采用修改</button>
        <button id="passChange">保留当前版</button>
      </div>
    </section>
    <button id="processView" type="button" aria-haspopup="dialog" hidden>
      <img alt="" />
      <span><span id="processName"></span><span>放大看</span></span>
    </button>
    <p id="turnProgress" role="status"></p>
    <button id="resumeChange" hidden>查看上轮进度</button>
    <button id="endTurn" hidden>完成这步后暂停</button>
    <div id="composer">
      <div class="commentLabel">
        <label id="prompt" for="rig-comment">想改哪里？</label>
        <button id="newTopic" hidden>另提要求</button>
      </div>
      <textarea id="comment" rows="3" maxlength="1600" placeholder="比如，眼睛睁小一点，保留现在的笑容。"></textarea>
      <button id="pairReference" type="button" hidden>添加参考图</button>
      <input id="pairFile" type="file" accept="image/png,image/jpeg" aria-label="为当前工程选择 PNG 或 JPEG 参考图" hidden />
      <label id="paintOption"><input type="checkbox" id="allowPaint"/> 必要时补画一处遮挡</label>
      <button id="askForChange" class="primary">试做一版</button>
    </div>
    <div id="turnQuote" hidden>
      <p id="requestScope"></p>
      <p id="requestTerms"></p>
      <div class="row"><button id="returnToInput">返回</button><button class="primary" id="approveChange">同意并试做</button></div>
    </div>
  </section>
  <section class="block" id="generate" hidden>
    <h2 id="makingTitle">让原画动起来</h2>
    <div id="making" hidden>
      <div><span>制作中</span><time id="elapsed"></time></div>
      <p id="brief"></p>
    </div>
    <button id="newTake" hidden>改要求，另做一版</button>
    <button id="choosePNG">选择参考图</button>
    <input id="reference" hidden type="file" accept="image/png,image/jpeg" aria-label="PNG 或 JPEG 参考图" />
    <img id="preview" class="reference" hidden alt="待提交参考图" />
    <textarea id="intent" placeholder="想让角色怎么动？例如，听到我说话时侧过头，轻轻眨一下眼。" maxlength="1600" rows="3" aria-label="制作要求"></textarea>
    <div class="models"><span>看图和修正</span><nimi-model-pill slot-id="director"></nimi-model-pill>
    <span>画分层稿</span><nimi-model-pill slot-id="illustrate"></nimi-model-pill></div>
    <div class="row" id="allowance"><label for="rig-budget">用量上限</label>
      <select id="budget" aria-label="用量上限"></select>
    </div>
    <label id="autoChoice"><input id="auto" type="checkbox" /> 初次制作通过检查后自动保存并展示</label>
    <p id="generationMode" hidden></p>
    <div id="choice">制作模型会收到原画、要求和试作画面。绘图及审图都可能计费。</div>
    <button id="verify">核对模型与费用</button>
    <button id="send" class="primary" hidden>同意并开始制作</button>
    <button id="cancelQuote">暂不制作</button>
    <div id="moments" role="group" aria-label="查看动作细节"></div>
    <p id="job" role="status"></p>
    <section id="clarify" hidden>
      <p id="artistQuestion"></p>
      <textarea id="artistAnswer" rows="2" maxlength="1600" aria-label="回复制作助手" placeholder="接着说，或按原要求继续"></textarea>
    </section>
    <p id="usage" hidden></p>
    <div class="row"><button id="pauseJob" hidden>完成这步后暂停</button><button id="stop" hidden>停止</button></div>
    <p id="stopCost" hidden>已提交的步骤可能计费。暂停后可从制作记录继续。</p>
    <button id="adopt" class="primary" hidden>打开工程，继续改</button>
    <small id="sceneNote" hidden>
      <span id="backdropNote">背景会单独成层。被挡住的部分在本机补齐，请检查动作边缘。打开工程后可撤销。</span>
      <span id="pieceNote" hidden>静物单独成层。被挡住的部分在本机补齐，打开工程后可撤销。 <button id="pieceEdit" aria-haspopup="dialog">重选静物</button></span>
    </small>
    <button id="useRegions" hidden>用已画好的分区继续</button>
    <button id="resume" hidden>继续制作</button>
    <button id="underpaint" hidden>检查并补画遮挡处</button>
    <details id="jobDetails" hidden><summary>查看诊断</summary>
      <p id="jobReason"></p>
      <ul id="jobFindings" aria-label="需要核对的细节"></ul>
    </details>
    <details id="steps" hidden><summary>查看制作过程</summary>
      <ol id="timeline"></ol>
      <details id="timing" hidden><summary>用量和耗时</summary><p id="tokenUsage"></p><div id="callTimes"></div></details>
    </details>
    <details id="takes"><summary>制作记录</summary>
      <select id="runs" aria-label="制作记录"></select>
      <button id="retrieve">刷新进度</button>
      <button id="newReview" hidden>重新检查候选 · 不重绘</button>
    </details>
    <section id="paired" hidden>
      <button id="chooseGuide">选择分层 SVG</button>
      <input hidden id="guide" type="file" accept=".svg,.svg.txt" aria-label="同构图的分层 SVG" />
      <p>已有同构图的分层稿？用它提取原画细节，文件留在本机。</p>
    </section>
    <details><summary>找回绘图结果</summary>
    <select id="history" aria-label="原请求"><option value="">选择原请求</option></select>
    <button id="find">按原请求查找</button></details>
    <button id="raw" hidden>下载 AI 原稿文本</button>
  </section>
  </div>
  <div class="block" id="diagnostic" hidden>
    <p id="checkSummary" role="status"></p>
    <details id="checkDetails">
      <summary>查看检查结果</summary>
      <ul id="issues" aria-label="导出前需要修正"></ul>
      <ul id="review" aria-label="建议核对"></ul>
    </details>
  </div>
</aside>
<dialog id="pieceDialog" aria-labelledby="rig-pieceTitle">
  <form method="dialog">
    <h2 id="pieceTitle">圈选静物</h2>
    <div class="piece-panes">
      <div class="piece-view">
        <canvas id="pieceSource" tabindex="0" aria-label="在原画上圈选静物" aria-describedby="rig-pieceKeys"></canvas>
      </div>
      <div class="piece-view">
        <canvas id="pieceView" aria-label="静物和角色预览"></canvas>
      </div>
      <div class="row">
        <button type="button" id="pieceBack" disabled>退一步</button>
        <button type="button" id="pieceClose" disabled>闭合轮廓</button>
      </div>
      <div class="row">
        <button type="button" id="pieceSolo" aria-pressed="false" disabled>只看静物</button>
        <input type="range" id="pieceTime" step="1" min="0" aria-label="试放动作">
      </div>
    </div>
    <small id="pieceKeys">拖动圈选，或沿边点选后闭合。<span id="pieceEffect"></span>方向键定位，空格落点，回车闭合。</small>
    <div class="row">
      <p role="status" id="pieceMessage"></p>
      <button value="cancel" autofocus>取消</button>
      <button value="apply" class="primary" id="pieceApply" disabled>保留静物</button>
    </div>
  </form>
</dialog>
<dialog id="pairDialog" aria-labelledby="rig-pairTitle" aria-describedby="rig-pairHint">
  <form method="dialog">
    <h2 id="pairTitle">用这张图继续修改？</h2>
    <div class="pairFrames">
      <figure><figcaption>分层原稿</figcaption></figure>
      <figure><figcaption>所选参考图</figcaption></figure>
    </div>
    <p id="pairHint"></p>
    <div class="row">
      <span>参考图会留在本机。确认试做后才会发给助手。</span>
      <button value="cancel" autofocus>取消</button>
      <button value="use" class="primary">使用这张图</button>
    </div>
  </form>
</dialog>
<dialog id="processDialog" aria-labelledby="rig-processTitle">
  <form method="dialog">
    <div class="row"><h2 id="processTitle"></h2><button autofocus>关闭</button></div>
    <img alt="制作助手正在检查的局部画面或动作序列" />
  </form>
</dialog>
<dialog id="duet" aria-labelledby="rig-duetTitle">
  <form method="dialog">
    <div class="row">
      <h2 id="duetTitle">对照试放</h2>
      <div class="segments">
        <button type="button" data-focus="all">全身</button>
        <button type="button" data-focus="face">面部</button>
        <button type="button" data-focus="chest">肩袖</button>
        <button type="button" data-focus="changes">看变化处</button>
      </div>
      <button value="close" aria-label="关闭试放">关闭</button>
    </div>
    <div id="duetFrames"></div>
    <div class="row">
      <button type="button" id="duetPlay">播放</button>
      <button type="button" id="duetIdle" aria-pressed="false" hidden>看待机</button>
      <button type="button" id="duetSwap" title="盯住同一处，来回看两版">左右互换</button>
      <input id="duetTime" aria-label="对照时间" type="range" min="0" step="1" />
      <time id="duetClock"></time>
      <button class="primary" value="keep">采用修改</button>
    </div>
  </form>
</dialog>
<dialog id="gazeDialog" aria-labelledby="rig-gazeTitle">
  <form method="dialog">
    <div class="row"><h2 id="gazeTitle">眼神对照</h2><button autofocus>关闭</button></div>
    <p id="eyeHint"></p>
    <div id="eyeLooks"></div>
    <details id="eyeDetail">
      <summary>逐眼检查选区、移动和回正</summary>
      <div id="gazeSheet" tabindex="0"></div>
    </details>
  </form>
</dialog>
<dialog id="irisDialog" aria-labelledby="rig-irisTitle">
  <form method="dialog">
    <div class="iris-pick">
      <h2 id="irisTitle"></h2>
      <div id="irisTools">
        <div class="segments" role="group" aria-label="框选部位">
          <button type="button" id="irisOnly">虹膜</button>
          <button type="button" id="wholeEye">整眼</button>
        </div>
        <button type="button" id="irisReset">还原选区</button>
      </div>
      <canvas id="irisSource" tabindex="0" aria-label="框选原稿中的虹膜" aria-describedby="rig-irisKeys"></canvas>
      <small id="irisKeys">拖动框选，或用方向键移动。按住 Shift 和方向键调整大小。</small>
      <p id="irisMessage" role="status"></p>
      <div class="row">
        <button value="cancel">取消</button>
        <button id="irisApply" value="apply" class="primary" disabled>采用校准</button>
      </div>
    </div>
    <div class="grip-preview">
      <canvas id="irisView" aria-label="注视效果"></canvas>
      <div class="row">
        <button type="button" id="irisCompare" aria-pressed="false" disabled>对照原眼神</button>
        <label>视线 <input id="irisGaze" type="range" min="-1" max="1" step="0.01"/></label>
      </div>
    </div>
  </form>
</dialog>
<dialog id="holdDialog" aria-labelledby="rig-holdTitle">
  <form method="dialog">
    <div class="grip-preview">
      <canvas id="holdCanvas" aria-label="在原画上点选手和袖口"></canvas>
      <div id="holdTransport" hidden>
        <button id="holdChange" type="button" aria-pressed="false">查看原动作</button>
        <input id="holdTime" aria-label="握持预览时间" type="range" min="0" step="1">
        <span id="holdClock"></span>
      </div>
    </div>
    <div class="grip-selection">
      <h2 id="holdTitle">双手握持</h2>
      <small id="holdName"></small>
      <h3 id="holdStep" aria-live="polite"></h3>
      <p id="holdResult" role="status"></p>
      <div id="holdOptions"></div>
      <div class="row">
        <button type="button" id="holdBack">上一步</button>
        <button value="cancel">取消</button>
        <button value="apply" class="primary" id="holdApply" disabled>采用握持</button>
      </div>
    </div>
  </form>
</dialog>
<dialog id="trailDialog" aria-labelledby="rig-trailTitle">
  <form method="dialog">
    <div class="row">
      <h2 id="trailTitle">修补残影</h2>
      <select id="trailSite" aria-label="选择遮挡部位"></select>
    </div>
    <div class="fringe-grid">
      <figure>
        <figcaption>原动作</figcaption>
        <canvas id="trailBefore" aria-label="原动作局部"></canvas>
      </figure>
      <figure>
        <figcaption>修补后</figcaption>
        <canvas id="trailAfter" aria-label="修补后局部"></canvas>
        <p id="trailMessage" role="status"></p>
      </figure>
    </div>
    <div class="row">
      <button type="button" id="trailPlay">播放</button>
      <input id="trailTime" type="range" min="0" step="1" aria-label="残影对照时间">
      <span class="timecode" id="trailClock"></span>
      <button type="button" id="trailRest">静止</button>
      <button type="button" id="trailLocate">查看残影</button>
    </div>
    <div>
      <label><input type="checkbox" id="trailCarry" aria-describedby="rig-trailHint"> 让轮廓跟随前景</label>
      <p id="trailHint"></p>
    </div>
    <div class="row">
      <span></span>
      <button value="cancel" autofocus>取消</button>
      <button value="apply" class="primary" id="trailApply" disabled>采用修补</button>
    </div>
  </form>
</dialog>
<dialog id="restoreInk" aria-labelledby="rig-inkTitle">
  <form method="dialog">
    <h2 id="inkTitle">选择要补回的部分</h2>
    <p>左边是当前图层，右边是补回后的预览。原本透空的地方可以不选。</p>
    <div id="inkChoices"></div>
    <div class="row">
      <button value="cancel" autofocus>取消</button>
      <button class="primary" id="restoreSelected" value="apply" disabled>补回所选</button>
    </div>
  </form>
</dialog>
<dialog id="spillDialog" aria-labelledby="rig-spillTitle">
  <form method="dialog">
    <h2 id="spillTitle"></h2>
    <div id="spillPick">
      <div>
        <h3 id="spillKeepLabel">保留 · 点图层上清晰可见的实色</h3>
        <div class="spill-frame">
          <canvas id="spillKeep" tabindex="0" role="button" aria-labelledby="rig-spillKeepLabel" aria-describedby="rig-spillMessage"></canvas>
        </div>
      </div>
      <div>
        <h3 id="spillRemoveLabel">去掉 · 点原画背景或残留底色</h3>
        <div class="spill-frame">
          <canvas id="spillRemove" tabindex="0" role="button" aria-labelledby="rig-spillRemoveLabel" aria-describedby="rig-spillMessage"></canvas>
        </div>
      </div>
    </div>
    <div id="spillPanes"></div>
    <div class="row">
      <p id="spillMessage" role="status"></p>
      <button type="button" id="spillRetry" hidden>重新取色</button>
      <button value="cancel">取消</button>
      <button value="apply" id="spillApply" class="primary" disabled>采用调整</button>
    </div>
  </form>
</dialog>
<dialog id="fringe" aria-labelledby="rig-fringeTitle">
  <form method="dialog">
    <h2 id="fringeTitle">亮边对照</h2>
    <div class="fringe-panes" id="fringePanes" tabindex="0" role="region" aria-label="图层局部对照"></div>
    <div class="row">
      <span id="fringeScope"></span>
      <button value="keep" autofocus>保留原样</button>
      <button value="apply" class="primary">采用调整</button>
    </div>
  </form>
</dialog>
<dialog id="unsaved" aria-labelledby="rig-unsavedTitle">
  <form method="dialog">
    <h2 id="unsavedTitle">保存修改？</h2>
    <p id="unsavedText"></p>
    <div class="row">
      <button value="keep" autofocus>继续编辑</button>
      <button value="discard">放弃修改</button>
      <button class="primary" value="save">保存并继续</button>
    </div>
  </form>
</dialog>
<div class="status" id="status" role="status"></div>`;
