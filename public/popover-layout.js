// Anchor a chooser inside the visible viewport, including the keyboard's
// reduced height and visualViewport offsets. Small screens may overlay the
// composer rather than force a minimum height above the top edge.
export function popoverLayout(anchor, viewport, { wide = false, preferredHeight } = {}) {
  const pad = 10, gap = 8;
  const leftEdge = (viewport.left || 0) + pad;
  const topEdge = (viewport.top || 0) + pad;
  const availableWidth = Math.max(0, viewport.width - 2 * pad);
  const availableHeight = Math.max(0, viewport.height - 2 * pad);
  const width = wide ? availableWidth : Math.min(440, availableWidth);
  const left = Math.max(leftEdge, Math.min(anchor.left, leftEdge + availableWidth - width));
  const above = Math.max(0, anchor.top - gap - topEdge);
  const below = Math.max(0, topEdge + availableHeight - anchor.bottom - gap);
  const desired = Math.min(preferredHeight || (wide ? 380 : 450), availableHeight);
  const minimumUseful = Math.min(240, desired);
  let height = desired, top;
  if (above >= minimumUseful) {
    height = Math.min(desired, above); top = anchor.top - gap - height;
  } else if (below >= minimumUseful) {
    height = Math.min(desired, below); top = anchor.bottom + gap;
  } else {
    top = Math.max(topEdge, anchor.top - gap - height);
  }
  top = Math.max(topEdge, Math.min(top, topEdge + availableHeight - height));
  return { left, top, width, maxHeight: height };
}

export function positionUsagePanel(id) {
  const details=document.getElementById(id),panel=details?.querySelector('.context-usage-panel');
  const card=document.getElementById('composerCard');
  if(!panel||!card)return;
  if(!details.open||!window.matchMedia('(max-width:760px)').matches){
    for(const key of ['left','right','top','bottom','width','maxHeight'])panel.style.removeProperty(key.replace(/[A-Z]/g,c=>'-'+c.toLowerCase()));
    return;
  }
  const vv=window.visualViewport;
  const layout=popoverLayout(card.getBoundingClientRect(),{
    left:vv?.offsetLeft||0,top:vv?.offsetTop||0,
    width:vv?.width||innerWidth,height:vv?.height||innerHeight,
  },{wide:true,preferredHeight:panel.scrollHeight+2});
  for(const [key,value]of Object.entries(layout))panel.style[key]=`${value}px`;
  panel.style.right='auto';panel.style.bottom='auto';
}
