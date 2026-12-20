# Learning Resources: Figma + React

## Figma

- **Video tutorials:** [Figma's official YouTube channel](https://www.youtube.com/@Figma) has beginner walkthroughs, Config talks, and deep dives on Auto Layout, Variables, and Dev Mode.
- **Community files:** [Figma Community](https://www.figma.com/community) offers free UI kits, design systems, and plugins you can duplicate and take apart. Search for "Material 3" or "iOS UI Kit" to study how production-grade components are built.
- **Tip:** Learn **Auto Layout** and **Components and Variants** early. They map almost directly to how React components and props work.

## React

- **Official docs:** https://react.dev is the best starting point. Its "Learn" section is interactive and covers modern hooks-based React.
- **Source and issues:** [facebook/react on GitHub](https://github.com/facebook/react) lets you read the changelog, follow RFCs, and see how the library evolves.
- **MDN tutorial:** [MDN: Getting started with React](https://developer.mozilla.org/en-US/docs/Learn/Tools_and_testing/Client-side_JavaScript_frameworks/React_getting_started) is a structured, framework-neutral intro that also reinforces JavaScript fundamentals.

## Bridging Design and Code

1. Design a small component in Figma, such as a card with variants.
2. Rebuild it in React, turning each Figma variant into a prop.
3. Compare spacing and typography using Dev Mode's inspect panel.

For example, in a Next.js project you might render that card in [src/app/page.tsx:42](src/app/page.tsx#L42), the page's main component.

## Getting Help

Questions or suggestions for this list can go to [hello@example.com](mailto:hello@example.com) (placeholder address, so swap in a real contact).
