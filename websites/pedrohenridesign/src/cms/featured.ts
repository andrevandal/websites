type Featurable = { data: { featured?: boolean | null } }

// Moves the first featured post to the front and keeps every other post in
// its place. The home mosaic gives its big card to the first post, so an
// editor picks that card by ticking "featured" on a post; without one, the
// newest post keeps it. A featured post outside the mosaic's range still
// leads, so the list is reordered before it is cut.
const featuredFirst = <T extends Featurable>(posts: T[]): T[] => {
  const index = posts.findIndex(post => post.data.featured)
  if (index <= 0) return posts

  return [posts[index]!, ...posts.slice(0, index), ...posts.slice(index + 1)]
}

export { featuredFirst }
