// 贪吃蛇：画布 400x400，20x20 格，每格 20px
(function(){
  var cv=document.getElementById('snake'), ctx=cv.getContext('2d');
  var N=20, S=20, snake, dir, nextDir, food, score, timer, speed, alive;
  var scoreEl=document.getElementById('score'), bestEl=document.getElementById('best');
  function reset(){
    snake=[{x:10,y:10},{x:9,y:10},{x:8,y:10}]; dir={x:1,y:0}; nextDir=dir;
    score=0; speed=150; alive=true; placeFood(); draw();
    scoreEl.textContent='分数：0';
    bestEl.textContent='最高分：'+Arcade.getBest('snake');
  }
  function placeFood(){
    while(true){
      var f={x:Math.floor(Math.random()*N), y:Math.floor(Math.random()*N)};
      if(!snake.some(function(p){return p.x===f.x&&p.y===f.y;})){ food=f; return; }
    }
  }
  function step(){
    if(!alive) return;
    dir=nextDir;
    var head={x:snake[0].x+dir.x, y:snake[0].y+dir.y};
    if(head.x<0||head.y<0||head.x>=N||head.y>=N||snake.some(function(p){return p.x===head.x&&p.y===head.y;})){
      alive=false; clearInterval(timer);
      Arcade.saveScore('snake', score);
      bestEl.textContent='最高分：'+Arcade.getBest('snake');
      scoreEl.textContent='撞到了！本局 '+score+' 分，点“重新开始”再来一局';
      return;
    }
    snake.unshift(head);
    if(head.x===food.x&&head.y===food.y){
      score+=10; scoreEl.textContent='分数：'+score;
      if(speed>70){ speed-=6; clearInterval(timer); timer=setInterval(step,speed); }
      placeFood();
    } else snake.pop();
    draw();
  }
  function draw(){
    ctx.fillStyle='#0b0a16'; ctx.fillRect(0,0,400,400);
    ctx.fillStyle='#ff5a5a'; ctx.beginPath(); ctx.arc(food.x*S+10, food.y*S+10, 8, 0, Math.PI*2); ctx.fill();
    snake.forEach(function(p,i){
      ctx.fillStyle=i===0?'#4ade80':'#22c55e';
      ctx.fillRect(p.x*S+2, p.y*S+2, S-4, S-4);
    });
  }
  function setDir(x,y){
    if(dir.x===-x&&dir.y===-y) return; // 不能直接掉头
    nextDir={x:x,y:y};
  }
  document.addEventListener('keydown',function(e){
    if(e.key==='ArrowUp'||e.key==='w') setDir(0,-1);
    else if(e.key==='ArrowDown'||e.key==='s') setDir(0,1);
    else if(e.key==='ArrowLeft'||e.key==='a') setDir(-1,0);
    else if(e.key==='ArrowRight'||e.key==='d') setDir(1,0);
    if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].indexOf(e.key)>=0) e.preventDefault();
  });
  document.querySelectorAll('[data-dir]').forEach(function(b){
    b.addEventListener('click',function(){
      var d=b.getAttribute('data-dir').split(',');
      setDir(parseInt(d[0],10), parseInt(d[1],10));
    });
  });
  document.getElementById('start').addEventListener('click',function(){
    clearInterval(timer); reset(); timer=setInterval(step,speed);
  });
  reset();
})();
