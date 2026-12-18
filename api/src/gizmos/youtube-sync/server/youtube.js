import {VIDEO_ID, SyncError, eligibleVideo} from './model.js';

// Requests go only to Google's fixed endpoint. No user-provided host, URL, redirect or key in logs.
export async function collectVideos({settings, apiKey, pages, existingIds=[], fetchImpl=fetch, clock=Date.now}) {
  const deadline = clock() + 180_000;
  let requests = 0, moreHistory = false, skipped = 0;
  async function yt(endpoint, params) {
    const remaining = deadline-clock();
    if (remaining <= 0) throw new SyncError('YouTube scan timed out. Try a smaller history scan.');
    let response;
    try {
      requests++;
      response = await fetchImpl('https://www.googleapis.com/youtube/v3/'+endpoint+'?'+new URLSearchParams(params),{
        headers:{'x-goog-api-key':apiKey}, redirect:'error', signal:AbortSignal.timeout(Math.min(20000, remaining))
      });
    } catch { throw new SyncError('Could not reach YouTube. Try again later.'); }
    if (!response.ok) {
      const message = response.status===403 ? 'Check the API key restrictions, YouTube API activation, and quota.' : response.status===400 ? 'Check the channel ID and API key.' : 'Try again later.';
      throw new SyncError('YouTube returned HTTP '+response.status+'. '+message);
    }
    let result;
    try { result = await response.json(); } catch { throw new SyncError('Invalid YouTube response.'); }
    if (!Array.isArray(result?.items)) throw new SyncError('Incomplete YouTube response.');
    return result;
  }
  const ids = new Set(existingIds.filter(x=>typeof x==='string'&&VIDEO_ID.test(x)));
  if (ids.size>5000) throw new SyncError('Collection exceeds the 5,000-video refresh limit. Contact the platform administrator.');
  const channelResponse = await yt('channels',{part:'contentDetails',id:settings.channels.join(',')});
  for (const channel of settings.channels) {
    const uploads = channelResponse.items.find(x=>x.id===channel)?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) throw new SyncError('No uploads playlist found for channel '+channel+'.');
    let token='';
    for(let i=0;i<pages;i++) {
      const result=await yt('playlistItems',{part:'contentDetails',playlistId:uploads,maxResults:'50',...(token?{pageToken:token}:{})});
      for(const item of result.items) {
        const id=item.contentDetails?.videoId;
        if (typeof id==='string'&&VIDEO_ID.test(id)) ids.add(id);
      }
      token=result.nextPageToken;
      if(!token) break;
    }
    if(token) moreHistory = true;
  }
  if(ids.size>5000) throw new SyncError('Scan exceeds the 5,000-video limit. Reduce history depth.');
  const list=[...ids],videos=[];
  for(let i=0;i<list.length;i+=50) {
    const requested = new Set(list.slice(i,i+50));
    const result=await yt('videos',{part:'snippet,status,liveStreamingDetails',id:[...requested].join(',')});
    for(const video of result.items) if(requested.has(video.id)&&eligibleVideo(video,settings.channels)) videos.push(video);
  }
  const unique = [...new Map(videos.map(v=>[v.id,v])).values()];
  skipped = ids.size-unique.length;
  return {videos:unique, stats:{checked:ids.size, eligible:unique.length, skipped, requests, more_history:moreHistory}};
}
