// 记忆翻牌：8 对图案，洗牌后配对，步数越少越好（分数 = 1000 - 步数*10，最低 100）
(function(){
  var board=document.getElementById('board'), scoreEl=document.getElementById('score'), bestEl=document.getElementById('best');
  var icons=['🌙','⭐','🐍','🎮','🍕','🚀','🎵','🌸'];
  var cards, open, matched, steps, lock;
  function reset(){
    var deck=icons.concat(icons).sort(function(){return Math.random()-0.5;});
    cards=deck; open=[]; matched=0; steps=0; lock=false;
    board.innerHTML='';
    deck.forEach(function(icon,i){
      var b=document.createElement('button');
      b.className='mcard'; b.textContent='?'; b.dataset.icon=icon; b.dataset.i=i;
      b.addEventListener('click',function(){ flip(b); });
      board.appendChild(b);
    });
    scoreEl.textContent='步数：0 · 已配对 0/8';
    bestEl.textContent='最高分：'+Arcade.getBest('memory');
  }
  function flip(b){
    if(lock||b.classList.contains('open')||b.classList.contains('done')) return;
    b.classList.add('open'); b.textContent=b.dataset.icon; open.push(b);
    if(open.length===2){
      steps++;
      if(open[0].dataset.icon===open[1].dataset.icon){
        open.forEach(function(x){ x.classList.add('done'); });
        matched++; open=[];
        if(matched===8){
          var s=Math.max(100, 1000-steps*10);
          Arcade.saveScore('memory', s);
          scoreEl.textContent='🎉 全部找齐！用了 '+steps+' 步，得分 '+s;
          bestEl.textContent='最高分：'+Arcade.getBest('memory');
        } else scoreEl.textContent='步数：'+steps+' · 已配对 '+matched+'/8';
      } else {
        lock=true;
        scoreEl.textContent='步数：'+steps+' · 已配对 '+matched+'/8';
        setTimeout(function(){
          open.forEach(function(x){ x.classList.remove('open'); x.textContent='?'; });
          open=[]; lock=false;
        }, 800);
      }
    }
  }
  document.getElementById('start').addEventListener('click',reset);
  reset();
})();
