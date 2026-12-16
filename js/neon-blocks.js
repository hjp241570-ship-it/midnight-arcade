// 霓虹方块 — 经典落块玩法，支持键盘与触屏
(function(){
  var cv=document.getElementById('nb'), ctx=cv.getContext('2d');
  var W=cv.width, H=cv.height, COLS=10, ROWS=20, CELL=W/COLS;
  var scoreEl=document.getElementById('score'), linesEl=document.getElementById('lines'), levelEl=document.getElementById('level'), bestEl=document.getElementById('best');
  var overlay=document.getElementById('overlay'), startBtn=document.getElementById('startBtn'), restartBtn=document.getElementById('restart');
  var leftBtn=document.getElementById('leftBtn'), rightBtn=document.getElementById('rightBtn'), rotateBtn=document.getElementById('rotateBtn'), downBtn=document.getElementById('downBtn'), dropBtn=document.getElementById('dropBtn'), pauseBtn=document.getElementById('pauseBtn');

  var SHAPES=[
    [[1,1,1,1]],
    [[1,1],[1,1]],
    [[0,1,0],[1,1,1]],
    [[1,0,0],[1,1,1]],
    [[0,0,1],[1,1,1]],
    [[0,1,1],[1,1,0]],
    [[1,1,0],[0,1,1]]
  ];
  var COLORS=['#2dd4bf','#f5c451','#f472b6','#ff7a45','#4ade80','#38bdf8','#a855f7'];
  var board, cur, next, score, lines, level, dropTimer, dropInterval, state, rafId, lastTime, flashRows;

  function emptyBoard(){
    var b=[];
    for(var y=0;y<ROWS;y++){ b.push(new Array(COLS).fill(0)); }
    return b;
  }
  function randPiece(){
    var i=Math.floor(Math.random()*SHAPES.length);
    return {shape:SHAPES[i].map(function(r){return r.slice();}), color:COLORS[i], x:Math.floor((COLS-SHAPES[i][0].length)/2), y:0};
  }
  function reset(){
    board=emptyBoard(); cur=randPiece(); next=randPiece();
    score=0; lines=0; level=1; dropTimer=0; dropInterval=800; flashRows=[];
    state='idle';
    scoreEl.textContent='0'; linesEl.textContent='0'; levelEl.textContent='1';
    bestEl.textContent=Arcade.getBest('neonblocks')||0;
    pauseBtn.textContent='⏸ 暂停';
    draw();
  }
  function start(){
    reset();
    state='running';
    overlay.classList.add('hide');
    lastTime=performance.now();
    rafId=requestAnimationFrame(loop);
  }
  function gameOver(){
    state='over';
    cancelAnimationFrame(rafId);
    Arcade.saveScore('neonblocks', score);
    bestEl.textContent=Arcade.getBest('neonblocks')||0;
    overlay.querySelector('h3').textContent='游戏结束';
    overlay.querySelector('p').textContent='本局得分 '+score+'，消除 '+lines+' 行。再来一局？';
    startBtn.textContent='再来一局';
    overlay.classList.remove('hide');
  }
  function collide(p, ox, oy, shape){
    var s=shape||p.shape;
    for(var y=0;y<s.length;y++) for(var x=0;x<s[y].length;x++){
      if(!s[y][x]) continue;
      var nx=p.x+x+ox, ny=p.y+y+oy;
      if(nx<0||nx>=COLS||ny>=ROWS) return true;
      if(ny>=0 && board[ny][nx]) return true;
    }
    return false;
  }
  function rotate(){
    if(state!=='running') return;
    var s=cur.shape, n=s.length, m=s[0].length;
    var r=[];
    for(var x=0;x<m;x++){ r.push([]); for(var y=n-1;y>=0;y--) r[x].push(s[y][x]); }
    if(!collide(cur,0,0,r)) cur.shape=r;
    else if(!collide(cur,1,0,r)){ cur.shape=r; cur.x++; }
    else if(!collide(cur,-1,0,r)){ cur.shape=r; cur.x--; }
    draw();
  }
  function move(dx){
    if(state!=='running') return;
    if(!collide(cur,dx,0)){ cur.x+=dx; draw(); }
  }
  function softDrop(){
    if(state!=='running') return;
    if(!collide(cur,0,1)){ cur.y++; score+=1; scoreEl.textContent=score; }
    else lock();
    draw();
  }
  function hardDrop(){
    if(state!=='running') return;
    while(!collide(cur,0,1)){ cur.y++; score+=2; }
    scoreEl.textContent=score;
    lock();
    draw();
  }
  function lock(){
    for(var y=0;y<cur.shape.length;y++) for(var x=0;x<cur.shape[y].length;x++){
      if(cur.shape[y][x]){
        var ny=cur.y+y;
        if(ny<0){ gameOver(); return; }
        board[ny][cur.x+x]=cur.color;
      }
    }
    clearLines();
    cur=next; next=randPiece();
    if(collide(cur,0,0)){ gameOver(); return; }
  }
  function clearLines(){
    var cleared=[];
    for(var y=ROWS-1;y>=0;y--){
      if(board[y].every(function(v){return v;})) cleared.push(y);
    }
    if(!cleared.length) return;
    flashRows=cleared.slice();
    cleared.forEach(function(y){ board.splice(y,1); board.unshift(new Array(COLS).fill(0)); });
    var pts=[0,100,300,500,800][cleared.length]||800;
    score+=pts*level; lines+=cleared.length;
    level=1+Math.floor(lines/10);
    dropInterval=Math.max(120, 800-(level-1)*70);
    scoreEl.textContent=score; linesEl.textContent=lines; levelEl.textContent=level;
  }
  function togglePause(){
    if(state==='running'){
      state='paused'; cancelAnimationFrame(rafId);
      pauseBtn.textContent='▶ 继续';
      overlay.querySelector('h3').textContent='已暂停';
      overlay.querySelector('p').textContent='点“继续”或按 P 恢复游戏。';
      startBtn.textContent='继续';
      overlay.classList.remove('hide');
    } else if(state==='paused'){
      state='running'; pauseBtn.textContent='⏸ 暂停';
      overlay.classList.add('hide');
      lastTime=performance.now(); rafId=requestAnimationFrame(loop);
    }
  }
  function loop(now){
    if(state!=='running') return;
    var dt=now-lastTime; lastTime=now;
    dropTimer+=dt;
    if(dropTimer>=dropInterval){ dropTimer=0; if(!collide(cur,0,1)) cur.y++; else lock(); }
    if(flashRows.length){ flashRows=[]; }
    draw();
    rafId=requestAnimationFrame(loop);
  }
  function drawCell(x,y,color,alpha){
    ctx.globalAlpha=alpha||1;
    ctx.fillStyle=color;
    ctx.fillRect(x*CELL+1, y*CELL+1, CELL-2, CELL-2);
    ctx.fillStyle='rgba(255,255,255,.18)';
    ctx.fillRect(x*CELL+1, y*CELL+1, CELL-2, 4);
    ctx.globalAlpha=1;
  }
  function draw(){
    ctx.fillStyle='#07080d'; ctx.fillRect(0,0,W,H);
    ctx.strokeStyle='rgba(255,255,255,.04)'; ctx.lineWidth=1;
    for(var gx=0;gx<=COLS;gx++){ ctx.beginPath(); ctx.moveTo(gx*CELL,0); ctx.lineTo(gx*CELL,H); ctx.stroke(); }
    for(var gy=0;gy<=ROWS;gy++){ ctx.beginPath(); ctx.moveTo(0,gy*CELL); ctx.lineTo(W,gy*CELL); ctx.stroke(); }
    for(var y=0;y<ROWS;y++) for(var x=0;x<COLS;x++){
      if(board[y][x]) drawCell(x,y,board[y][x]);
    }
    if(cur){
      for(var cy=0;cy<cur.shape.length;cy++) for(var cx=0;cx<cur.shape[cy].length;cx++){
        if(cur.shape[cy][cx]) drawCell(cur.x+cx, cur.y+cy, cur.color);
      }
    }
  }
  document.addEventListener('keydown', function(e){
    if(e.key==='ArrowLeft'||e.key==='a'||e.key==='A'){ move(-1); e.preventDefault(); }
    else if(e.key==='ArrowRight'||e.key==='d'||e.key==='D'){ move(1); e.preventDefault(); }
    else if(e.key==='ArrowUp'||e.key==='w'||e.key==='W'){ rotate(); e.preventDefault(); }
    else if(e.key==='ArrowDown'||e.key==='s'||e.key==='S'){ softDrop(); e.preventDefault(); }
    else if(e.code==='Space'){ hardDrop(); e.preventDefault(); }
    else if(e.key==='p'||e.key==='P'){ togglePause(); }
    else if(e.key==='Enter' && (state==='idle'||state==='over')){ start(); }
  });
  var tsx=null, tsy=null;
  cv.addEventListener('touchstart', function(e){ tsx=e.touches[0].clientX; tsy=e.touches[0].clientY; }, {passive:true});
  cv.addEventListener('touchend', function(e){
    if(tsx===null) return;
    var dx=e.changedTouches[0].clientX-tsx, dy=e.changedTouches[0].clientY-tsy;
    if(state==='idle'||state==='over'){ start(); }
    else if(Math.abs(dx)>Math.abs(dy) && Math.abs(dx)>24){ move(dx>0?1:-1); }
    else if(dy>40){ hardDrop(); }
    else if(Math.abs(dx)<16 && Math.abs(dy)<16){ rotate(); }
    tsx=null; tsy=null;
  }, {passive:true});
  leftBtn.addEventListener('click', function(){ move(-1); });
  rightBtn.addEventListener('click', function(){ move(1); });
  rotateBtn.addEventListener('click', rotate);
  downBtn.addEventListener('click', softDrop);
  dropBtn.addEventListener('click', hardDrop);
  pauseBtn.addEventListener('click', togglePause);
  startBtn.addEventListener('click', function(){ if(state==='paused') togglePause(); else start(); });
  restartBtn.addEventListener('click', start);
  reset();
})();
