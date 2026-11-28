// 打地鼠：30 秒，地鼠随机冒头 700ms，点中 +1
(function(){
  var board=document.getElementById('board'), scoreEl=document.getElementById('score'), bestEl=document.getElementById('best'), btn=document.getElementById('start');
  var score, timeLeft, timer, moleTimer, holes=[];
  function build(){
    board.innerHTML=''; holes=[];
    for(var i=0;i<9;i++){
      var h=document.createElement('button');
      h.className='hole'; h.textContent='🕳️';
      h.addEventListener('click',function(){
        if(this.classList.contains('up')){ score++; this.classList.remove('up'); this.textContent='🕳️'; scoreEl.textContent='分数：'+score+' · 剩余 '+timeLeft+' 秒'; }
      });
      board.appendChild(h); holes.push(h);
    }
  }
  function pop(){
    holes.forEach(function(h){ h.classList.remove('up'); h.textContent='🕳️'; });
    var h=holes[Math.floor(Math.random()*holes.length)];
    h.classList.add('up'); h.textContent='🐹';
    setTimeout(function(){ if(h.classList.contains('up')){ h.classList.remove('up'); h.textContent='🕳️'; } }, 700);
  }
  function end(){
    clearInterval(timer); clearInterval(moleTimer);
    holes.forEach(function(h){ h.classList.remove('up'); h.textContent='🕳️'; });
    Arcade.saveScore('whack', score);
    scoreEl.textContent='时间到！本局 '+score+' 分';
    bestEl.textContent='最高分：'+Arcade.getBest('whack');
    btn.disabled=false; btn.textContent='再玩一次';
  }
  btn.addEventListener('click',function(){
    build(); score=0; timeLeft=30; btn.disabled=true; btn.textContent='进行中…';
    scoreEl.textContent='分数：0 · 剩余 30 秒';
    bestEl.textContent='最高分：'+Arcade.getBest('whack');
    moleTimer=setInterval(pop, 800); pop();
    timer=setInterval(function(){
      timeLeft--;
      scoreEl.textContent='分数：'+score+' · 剩余 '+timeLeft+' 秒';
      if(timeLeft<=0) end();
    }, 1000);
  });
  build();
  scoreEl.textContent='点“开始”后，30 秒内多打几只';
  bestEl.textContent='最高分：'+Arcade.getBest('whack');
})();
