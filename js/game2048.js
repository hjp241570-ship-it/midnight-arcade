// 2048：4x4 格，滑动合并，拼出 2048
(function(){
  var gridEl=document.getElementById('grid'), scoreEl=document.getElementById('score'), bestEl=document.getElementById('best');
  var g, score;
  function reset(){
    g=[[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]]; score=0;
    add(); add(); render();
    scoreEl.textContent='分数：0'; bestEl.textContent='最高分：'+Arcade.getBest('n2048');
  }
  function add(){
    var empty=[];
    g.forEach(function(r,i){ r.forEach(function(v,j){ if(!v) empty.push([i,j]); }); });
    if(!empty.length) return;
    var c=empty[Math.floor(Math.random()*empty.length)];
    g[c[0]][c[1]]=Math.random()<0.9?2:4;
  }
  function slide(row){
    var a=row.filter(function(v){return v;});
    for(var i=0;i<a.length-1;i++){
      if(a[i]===a[i+1]){ a[i]*=2; score+=a[i]; a.splice(i+1,1); }
    }
    while(a.length<4) a.push(0);
    return a;
  }
  function move(dir){
    var before=JSON.stringify(g);
    for(var i=0;i<4;i++){
      var row;
      if(dir==='left'){ g[i]=slide(g[i]); }
      else if(dir==='right'){ g[i]=slide(g[i].slice().reverse()).reverse(); }
      else if(dir==='up'){ row=slide([g[0][i],g[1][i],g[2][i],g[3][i]]); for(var r=0;r<4;r++) g[r][i]=row[r]; }
      else if(dir==='down'){ row=slide([g[3][i],g[2][i],g[1][i],g[0][i]]).reverse(); for(var r2=0;r2<4;r2++) g[r2][i]=row[r2]; }
    }
    if(JSON.stringify(g)!==before){ add(); render(); checkEnd(); }
  }
  function render(){
    gridEl.innerHTML='';
    g.forEach(function(r){
      r.forEach(function(v){
        var d=document.createElement('div');
        d.className='tile'+(v?' n'+v:''); d.textContent=v||'';
        gridEl.appendChild(d);
      });
    });
    scoreEl.textContent='分数：'+score;
    Arcade.saveScore('n2048', score);
    bestEl.textContent='最高分：'+Arcade.getBest('n2048');
  }
  function checkEnd(){
    var can=g.some(function(r){return r.indexOf(0)>=0;});
    if(!can){
      for(var i=0;i<4;i++) for(var j=0;j<4;j++){
        if((j<3&&g[i][j]===g[i][j+1])||(i<3&&g[i][j]===g[i+1][j])) can=true;
      }
    }
    if(!can) scoreEl.textContent='结束了！本局 '+score+' 分，点“重新开始”';
    if(g.some(function(r){return r.indexOf(2048)>=0;})) scoreEl.textContent='🎉 拼出 2048 了！分数 '+score+'，还可以继续';
  }
  document.addEventListener('keydown',function(e){
    var m={ArrowLeft:'left',ArrowUp:'up',ArrowRight:'right',ArrowDown:'down'};
    if(m[e.key]){ move(m[e.key]); e.preventDefault(); }
  });
  // 触屏滑动
  var sx,sy;
  gridEl.addEventListener('touchstart',function(e){ sx=e.touches[0].clientX; sy=e.touches[0].clientY; },{passive:true});
  gridEl.addEventListener('touchend',function(e){
    var dx=e.changedTouches[0].clientX-sx, dy=e.changedTouches[0].clientY-sy;
    if(Math.abs(dx)>Math.abs(dy)) move(dx>0?'right':'left'); else move(dy>0?'down':'up');
  },{passive:true});
  document.getElementById('start').addEventListener('click',reset);
  reset();
})();
