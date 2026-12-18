export const layout = `
<div class="bar">
  <button id="undo" aria-label="撤销" title="撤销" disabled><svg viewBox="0 0 24 24"><path d="M10 4 4 10l6 6M4 10h9q7 0 7 8"/></svg></button>
  <button id="redo" aria-label="重做" title="重做" disabled><svg viewBox="0 0 24 24"><path d="m14 4 6 6-6 6M20 10h-9q-7 0-7 8"/></svg></button>
  <button class="name" id="title" title="更改工程名称">原画</button>
  <span id="saved"></span>
  <button id="save" disabled>保存</button>
  <button id="copy" disabled>另存副本</button>
  <button id="export" class="primary" popovertarget="rig-exports">导出 <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
  <div id="exports" popover>
    <button id="deliver" disabled>动画 · GLB<small>供其他播放器使用，保留动作和口型</small></button>
    <button id="carry" disabled>工程 · NRIG<small>包含原稿、绑定和可撤销的编辑记录</small></button>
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
    <select id="focus" aria-label="查看部位"><option value="all">全身</option><option value="face">面部</option><option value="chest">肩袖</option></select>
    <label><input id="original" type="checkbox"/>原稿</label>
    <label><input id="wire" type="checkbox"/>网格</label>
    <label><input id="solo" type="checkbox"/>隔离</label>
    <label><input id="crop" type="checkbox"/>框选</label>
    <label hidden><input id="compare" type="checkbox" disabled/>参考图</label>
  </div>
  <div class="viewport">
    <div class="intro" id="intro">
      <h2>打开原画</h2>
      <button class="primary" id="pick">选择分层稿</button>
      <p>RGB 8 位 PSD 或静态 SVG</p>
      <button id="png">选择 PNG 原画</button>
    </div>
    <input hidden type="file" id="file" accept=".svg,.psd,.nrig"/>
    <canvas id="canvas" hidden tabindex="-1" aria-label="原画画布"></canvas>
    <img id="comparison" alt="参考图" hidden/>
    <div class="frame" id="frame" hidden></div>
  </div>
  <div class="playbar">
    <div class="row">
      <button id="reset" aria-label="回正" title="回到起点"><svg viewBox="0 0 24 24"><path d="M5 5v14M19 5 8 12l11 7z"/></svg></button>
      <button id="play" disabled>播放</button>
      <span class="timecode" id="timecode">0 ms</span><button id="locate" hidden></button><span></span><small class="legend"><i>转头</i><i>闭眼</i><i>张口</i></small>
    </div>
    <div class="take">
      <div class="marks"><span>0</span><span>0.8s</span><span>1.6s</span><span>2.4s</span><span>3.2s</span></div>
      <svg id="curves" viewBox="0 0 800 50" preserveAspectRatio="none"></svg>
      <input class="time" id="time" type="range" min="0" max="3200" value="0" aria-label="倾听时间"/>
      <span id="cursor"></span>
    </div>
  </div>
</section>
<aside class="column controls">
  <nav class="sections" aria-label="原画属性">
    <button data-pane="animate">动作</button>
    <button data-pane="layer">图层</button>
    <button data-pane="generate">分层</button>
  </nav>
  <div class="scroll">
  <div id="editing" hidden>
    <div class="block" id="animate">
      <h2>头部与眼口</h2>
      <div id="motion"></div>
      <details><summary>动作信息</summary><p id="info"></p><p>发梢与袖摆随转头和摆臂变化。左眼补偿只影响转头时的半闭眼。</p></details>
    </div>
    <section class="block" id="layer" hidden>
      <h2 id="part">选择图层</h2>
      <nav class="segments" id="editTools">
        <button data-tool="bind">绑定</button>
        <button data-tool="shadeTool">调色</button>
        <button data-tool="redrawTool">重绘</button>
      </nav>
      <div class="tool" id="bind">
        <small>绑定部位</small>
      <select id="role" aria-label="绑定部位"></select>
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
  <section class="block" id="generate" hidden>
    <h2>原画分层</h2>
    <button id="choosePNG">选择 PNG 参考图</button>
    <input id="reference" hidden type="file" accept="image/png" aria-label="PNG 参考图" />
    <img id="preview" class="reference" hidden alt="待提交参考图" />
    <section id="paired" hidden>
      <button id="chooseGuide">选择分层 SVG</button>
      <input hidden id="guide" type="file" accept=".svg,.svg.txt" aria-label="同构图的分层 SVG" />
      <p>已有同构图的分层稿？用它提取原画细节，文件留在本机。</p>
    </section>
    <h2>让 AI 分层</h2>
    <nimi-model-pill slot-id="illustrate"></nimi-model-pill>
    <textarea id="intent" placeholder="可选，例如保留衣领上的刺绣" maxlength="1600" rows="2" aria-label="制作要求"></textarea>
    <button id="verify">核对模型与费用</button>
    <p id="choice">提交后，所选模型会收到参考图和制作要求。可能计费，取消后仍可能产生费用。</p>
    <label id="autoChoice"><input id="auto" type="checkbox" /> 初次制作通过检查后自动保存并展示</label>
    <p id="generationMode" hidden></p>
    <div class="row"><button id="send" disabled>同意并生成</button><button id="stop" disabled>取消生成</button></div>
    <details><summary>找回上次结果</summary>
    <select id="history" aria-label="原请求"><option value="">选择原请求</option></select>
    <button id="find">按原请求查找</button></details>
    <button id="raw" hidden>下载 AI 原稿文本</button>
    <button id="adopt" hidden>将候选作为新工程打开</button>
    <p id="job" role="status"></p>
    <details id="jobDetails" hidden><summary>查看诊断</summary><p id="jobReason"></p></details>
  </section>
  </div>
  <div class="block" id="diagnostic" role="status" hidden>
    <p class="warn" id="review" hidden></p>
    <p id="issues"></p>
  </div>
</aside>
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
