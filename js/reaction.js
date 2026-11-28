// 反应测试：5 次，变绿立刻点，取平均，越小越好
(function(){
  var box=document.getElementById('box'), scoreEl=document.getElementById('score'), bestEl=document.getElementById('best'), btn=document.getElementById('start');
  var state='idle', t0=0, timer=null, results=[];
  function setBox(cls, text){ box.className='react-box '+cls; box.textContent=text; }
  function next(){
    state='wait'; setBox('wait','等它变绿…别提前点');
    timer=setTimeout(function(){
      state='go'; t0=Date.now(); setBox('go','点！');
    }, 1000+Math.random()*3000);
  }
  box.addEventListener('click',function(){
    if(state==='wait'){ clearTimeout(timer); state='idle'; setBox('','太急了！提前点了，重新来'); btn.disabled=false; }
    else if(state==='go'){
      var ms=Date.now()-t0; results.push(ms);
      if(results.length<5){
        scoreEl.textContent='第 '+results.length+' 次：'+ms+' ms · 平均 '+(results.reduce(function(a,b){return a+b;},0)/results.length).toFixed(0)+' ms';
        next();
      } else {
        var avg=Math.round(results.reduce(function(a,b){return a+b;},0)/results.length);
        Arcade.saveScore('reaction', avg);
        scoreEl.textContent='5 次测完，平均 '+avg+' ms（'+results.join('、')+'）';
        bestEl.textContent='最好：'+Arcade.getBest('reaction')+' ms';
        state='idle'; setBox('','测完了，平均 '+avg+' ms'); btn.disabled=false; btn.textContent='再测一次';
      }
    }
  });
  btn.addEventListener('click',function(){
    results=[]; btn.disabled=true; btn.textContent='测验中…';
    scoreEl.textContent='准备：5 次，取平均';
    next();
  });
  bestEl.textContent='最好：'+(Arcade.getBest('reaction')||'—');
})();
