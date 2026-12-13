import { autoCorrect } from './autoCorrection';

self.onmessage = ({data}) => {
  try {
    self.postMessage(autoCorrect(data.draft, data.order, data.units, data.full));
  } catch (reason) {
    self.postMessage({error:String(reason)});
  }
};
