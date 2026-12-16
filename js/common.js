// 深夜游戏厅 — 公共代码：最高分存本地，不用服务器，不用账号
(function(){
  function readScores(){
    try{ return JSON.parse(localStorage.getItem('midnight-arcade-scores')||'{}'); }catch(e){ return {}; }
  }
  function saveScore(game, score){
    if(!score && score!==0) return;
    var all = readScores();
    var old = all[game]||0;
    // 反应测试是越小越好，其他是越大越好
    var better = (game==='reaction') ? (old===0 || score<old) : (score>old);
    if(better){ all[game]=score; try{ localStorage.setItem('midnight-arcade-scores', JSON.stringify(all)); }catch(e){} }
    return all[game];
  }
  function getBest(game){ return readScores()[game]||0; }
  function renderBest(){
    document.querySelectorAll('[data-best]').forEach(function(el){
      var g=el.getAttribute('data-best'), v=getBest(g);
      el.textContent = v ? (g==='reaction' ? ('最好：'+v+' ms') : ('最高分：'+v)) : '还没记录';
    });
  }
  function renderBoard(){
    var tb=document.getElementById('score-board'); if(!tb) return;
    var names={snake:'贪吃蛇', n2048:'2048', memory:'记忆翻牌', whack:'打地鼠', reaction:'反应测试', guess:'猜数字', racing:'赛车', parachute:'跳伞', runner:'跑酷', parkour:'霓虹跑酷', neonblocks:'霓虹方块'};
    var rows=Object.keys(names).map(function(k){
      var v=getBest(k);
      return '<tr><td>'+names[k]+'</td><td>'+(v? (k==='reaction'? v+' ms' : v) : '—')+'</td><td>'+(v?'已记录':'来挑战')+'</td></tr>';
    }).join('');
    tb.innerHTML=rows;
  }
  window.Arcade={saveScore:saveScore,getBest:getBest,renderBest:renderBest,renderBoard:renderBoard};
  document.addEventListener('DOMContentLoaded',function(){ renderBest(); renderBoard(); });
  // 首页搜索/筛选后，重新渲染可见卡片上的最高分
  document.addEventListener('input',function(e){ if(e.target && e.target.id==='gameSearch') renderBest(); });
  document.addEventListener('click',function(e){ if(e.target && e.target.classList && e.target.classList.contains('chip')) renderBest(); });
})();
