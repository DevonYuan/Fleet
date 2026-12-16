import { Component, type ErrorInfo, type ReactNode } from 'react'

interface ErrorBoundaryProps {
  children: ReactNode
}

interface ErrorBoundaryState {
  message: string | null
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { message: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { message: error instanceof Error ? error.message : 'Unexpected error.' }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Fleet view crashed:', error, info)
  }

  render(): ReactNode {
    if (this.state.message) {
      return (
        <section className="panel">
          <div className="panel-icon" aria-hidden="true">
            !
          </div>
          <h1>Something went wrong</h1>
          <p>{this.state.message}</p>
          <button
            type="button"
            className="placeholder"
            onClick={() => this.setState({ message: null })}
          >
            Try again
          </button>
        </section>
      )
    }

    return this.props.children
  }
}
