import type { ReactNode } from "react"

interface PageContainerProps {
  children: ReactNode
  className?: string
}

/**
 * Standard page container for consistent width and padding across all pages.
 * Uses max-w-7xl (1280px) as the standard width.
 * Added w-full to ensure consistent width behavior and prevent layout shift
 */
export function PageContainer({ children, className = "" }: PageContainerProps) {
  return <div className={`w-full p-4 lg:p-6 max-w-7xl mx-auto ${className}`}>{children}</div>
}
