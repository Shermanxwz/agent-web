// One local asset per companion. This module is also imported by the schedule API.
// Keep sidebar order independent of model availability or the order of jobs.
export const companions = {
  muse: { name: 'Muse', provider: 'Meta', avatar: '/platform-icons/jarvis-avatar.png?v=3' },
  dots: { name: 'Dots', provider: 'OpenAI', avatar: '/platform-icons/dots-avatar.png?v=3' },
  gemini: {
    name: 'Gemini',
    provider: 'Google',
    avatar: '/platform-icons/gemini-avatar.svg?v=1',
    agentAvatar: '/platform-icons/gemini-agent-avatar.svg?v=1',
  },
};

export const companionOrder = Object.keys(companions);

export function companionKeyForModel(model) {
  const [key, id] = String(model || '').trim().toLowerCase().split('/', 2);
  return id && Object.hasOwn(companions, key) ? key : '';
}

export function bindCompanionAvatars(key) {
  const { avatar } = companions[key];
  for (const img of document.querySelectorAll(`img[data-companion-avatar="${key}"]`)) img.src = avatar;
  return avatar;
}
