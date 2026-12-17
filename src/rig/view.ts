export const layout = `
<div class="bar">
  <button id="import">打开原稿或工程</button>
  <input hidden type="file" id="file" accept=".svg,.psd,.nrig" />
  <button id="save" disabled>保存</button>
  <button id="carry" disabled>带走工程</button>
  <span class="name" id="title">未打开工程</span>
  <button id="undo" disabled>撤销</button>
  <button id="redo" disabled>重做</button>
  <button class="primary" id="deliver" disabled>导出 GLB</button>
</div>
<aside class="column">
  <div class="block">
    <h2>本机存档</h2>
    <div class="row"><input id="copyName" class="name" type="text" maxlength="256" placeholder="副本名称" aria-label="副本名称" /><button id="copy" disabled>另存</button></div>
    <select id="stored" aria-label="本机存档"><option value="">选择工程</option></select>
    <small id="storedHint" hidden></small>
    <div class="row"><button id="open">打开</button><button id="refresh">刷新列表</button></div>
  </div>
  <div class="block">
    <h2 id="layerTitle">图层</h2>
    <p>按从前到后的画序排列。多选可跨层调色。</p>
    <div class="row"><button id="left">角色左袖</button><button id="top">上衣</button><button id="none">清除</button></div>
  </div>
  <div id="layers" class="layers"></div>
</aside>
<section class="stage-area">
  <div class="row">
    <select id="focus" aria-label="查看部位"><option value="all">全身</option><option value="face">面部</option><option value="chest">肩袖</option></select>
    <label><input id="original" type="checkbox" />原版</label>
    <label><input id="wire" type="checkbox" />网格</label>
    <label><input id="solo" type="checkbox" />隔离</label>
    <label><input id="crop" type="checkbox" />框选</label>
    <label><input id="compare" type="checkbox" disabled />参考图</label>
  </div>
  <div class="viewport">
    <div class="intro" id="intro">
      <h2>让分层原画动起来</h2>
      <p>在本机为脸、眼口和肩袖生成网格。调好动作后，导出一份能在其他播放器中打开的作品。</p>
      <button class="primary" id="pick">打开分层 SVG 或 PSD</button>
      <p>只有单张 PNG？可在右侧选择 AI 分层，先核对使用范围与费用。</p>
    </div>
    <canvas id="canvas" hidden></canvas>
    <img id="comparison" alt="原始参考图" hidden />
    <div class="frame" id="frame" hidden></div>
  </div>
  <div class="row">
    <button id="play" disabled>播放</button>
    <button id="reset" disabled>回正</button>
    <input class="time" id="time" type="range" min="0" max="3200" value="0" aria-label="倾听时间" />
    <span class="timecode" id="timecode">0 ms</span>
  </div>
</section>
<aside class="column controls">
  <div class="block" id="diagnostic">
    <h2>绑定检查</h2>
    <p class="warn" id="review" hidden></p>
    <p id="issues">使用 RGB 8 位 PSD 或静态 SVG。请给脸部、眼白、虹膜、闭眼线、张口和闭唇分别命名。</p>
  </div>
  <div id="editing" hidden>
    <div class="block">
      <h2>局部重绘</h2>
      <p>选择同画布比例的分层 SVG 或 PSD。可替换一层，或在所选层前后补入缺件，保留原稿和动作。</p>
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
    <div class="block">
      <h2>倾听 · 3.2 秒</h2>
      <div class="row"><button id="test">转头与眼口</button><button id="half">半闭眼</button></div>
      <div id="motion" style="display:grid;gap:10px"></div>
      <p>左眼补偿仅在转头同时半闭眼时生效。导出会烘焙这段动作，无法在播放器中继续调节绑定。</p>
    </div>
    <div class="block">
      <h2>局部明暗</h2>
      <p id="selection">选择图层或拖动框选。上衣可能和皮肤共层，请框选布料或取样。</p>
      <div id="shade"></div>
      <div class="row"><button id="sample">在画面取色</button><button id="clear">取消范围</button></div>
      <div id="tolerance"></div>
      <button id="apply">应用到所选图层</button>
    </div>
    <div class="block">
      <h2>局部重绑</h2>
      <p id="part">选择一个图层</p>
      <select id="role" aria-label="绑定部位"></select>
      <div id="stack" hidden>
        <label>画序参考层<select id="behind" aria-label="画序参考层"></select></label>
        <button id="raise">将所选层放到它前面</button>
        <p>虹膜和高光随眼白移动。请检查转头、眨眼和张口时的遮挡。</p>
      </div>
      <div id="joint" style="display:grid;gap:10px"></div>
      <p id="sleeveNote" hidden>改变袖型将重算这只袖子的网格。保留动作和相对支点，请检查袖口与手臂的搭接。</p>
    </div>
  </div>
  <div class="block">
    <h2>AI 分层与遮挡补全</h2>
    <nimi-model-pill slot-id="illustrate"></nimi-model-pill>
    <input id="reference" class="file" type="file" accept="image/png" aria-label="PNG 参考图" />
    <img id="preview" class="reference" hidden alt="待提交参考图" />
    <textarea id="intent" placeholder="可选，例如保留衣领上的刺绣" maxlength="1600" rows="2" aria-label="制作要求"></textarea>
    <button id="verify">核对模型与费用</button>
    <p id="choice">提交 1 次 SVG 生成，包含参考图和制作要求。云端或外部模型会收到这些材料，可能计费，取消后仍可能产生费用。</p>
    <label id="autoChoice"><input id="auto" type="checkbox" /> 初次制作通过检查后自动保存并展示</label>
    <p id="generationMode" hidden></p>
    <div class="row"><button id="send" disabled>同意并生成</button><button id="stop" disabled>取消生成</button></div>
    <select id="history" aria-label="原请求"><option value="">选择原请求</option></select>
    <button id="find">找回原请求</button>
    <button id="raw" hidden>下载 AI 原稿文本</button>
    <button id="adopt" hidden>将候选作为新工程打开</button>
    <p id="job" role="status"></p>
  </div>
</aside>
<div class="status" id="status" role="status">本机操作不会改变伙伴正式使用的作品。请仅使用已获准的素材。</div>`;
