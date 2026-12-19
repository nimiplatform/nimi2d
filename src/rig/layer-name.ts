// Only the part names in the drawing request have known meanings. Keep
// custom artist labels and the underlying names used for matching intact.
const partLabels = new Map([
  ['back_hair', '后发'],
  ['hair_bangs', '刘海'],
  ['face_base', '脸部底色'],
  ['body_inner', '身体底层'],
  ['shirt', '上衣'],
  ['collar', '领口'],
  ['nose', '鼻子'],
  ['mouth_closed', '闭嘴'],
  ['mouth_open', '张嘴'],
]);
for (const [tag, side] of [
  ['L', '左'],
  ['R', '右'],
]) {
  for (const [name, label] of [
    ['arm', '臂'],
    ['sleeve', '袖'],
    ['leg', '腿'],
    ['brow', '眉'],
    ['ear', '耳'],
  ])
    partLabels.set(name + '_' + tag, side + label);
  for (const [name, label] of [
    ['sclera', '眼白'],
    ['iris', '眼虹膜'],
    ['lash', '眼睫毛'],
    ['lashes', '眼睫毛'],
    ['closed', '眼闭合'],
    ['highlight', '眼高光'],
  ])
    partLabels.set('eye_' + tag + '_' + name, side + label);
}

export const layerName = (name: string) => partLabels.get(name) ?? name;
