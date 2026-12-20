document.body.innerHTML = '<output id="scroll-status" style="position:fixed;right:0;top:0">0,0</output><div id="wheel" style="position:fixed;left:10px;top:10px;width:240px;height:160px;overflow:auto"><div style="width:1600px;height:1600px">Scroll fixture</div></div>';
const wheel = document.querySelector('#wheel');
function publishScrollPosition() {
  const position = `${wheel.scrollLeft},${wheel.scrollTop}`;
  document.querySelector('#scroll-status').textContent = position;
  document.title = `Wheel ${position}`;
}
wheel.addEventListener('scroll', publishScrollPosition);
publishScrollPosition();
